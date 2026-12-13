import { DevHubError, type Executor } from "@devhub/contracts";
import { gitObjectId, gitRun } from "../git";

const objectFormats = new Map([["sha1", 40], ["sha256", 64]]);

// Preview and creation both compute the same objects. The caller owns checkout and ref updates.
export async function combineRevisions(run: Executor, source: string, base: string, additions: string[], _preview: boolean): Promise<string> {
  const git = (...args: string[]) => gitRun(run, ["-C", source, ...args], { timeoutMs: 120_000, maxOutputBytes: 1_048_576 });
  const format = await git("rev-parse", "--show-object-format");
  const length = objectFormats.get(format.stdout.trim());
  if (format.code !== 0 || !length) throw new DevHubError("Cannot determine the repository object format", "integration_failed", 409);
  const isFullId = (sha: string) => sha.length === length && gitObjectId.test(sha);
  for (const sha of new Set([base, ...additions])) {
    if (!isFullId(sha)) throw new DevHubError("Integration requires resolved Git commit IDs", "invalid_ref", 400);
    const object = await git("cat-file", "-t", sha);
    if (object.code !== 0 || object.stdout.trim() !== "commit") {
      throw new DevHubError("An integration commit is unavailable in the declared repository", "invalid_ref", 409);
    }
  }

  let combined = base;
  for (const sha of additions) {
    const merge = await git("merge-tree", "--write-tree", "--no-messages", "--name-only", combined, sha);
    if (merge.code === 1) throw new DevHubError("The selected Git revisions conflict", "integration_conflict", 409);
    const tree = merge.stdout.trim();
    if (merge.code !== 0 || !isFullId(tree)) throw new DevHubError("Cannot combine the selected Git revisions", "integration_failed", 409);
    const commit = await git("commit-tree", tree, "-p", combined, "-p", sha, "-m", "DevHub synthetic integration");
    combined = commit.stdout.trim();
    if (commit.code !== 0 || !isFullId(combined)) throw new DevHubError("Cannot write the integration commit", "integration_failed", 409);
  }
  return combined;
}
