import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guardExecutor } from "../guard";
import { execCommand } from "../runtime/executor";
import { combineRevisions } from "./integration";

const roots: string[] = [];
const run = guardExecutor(execCommand);
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

async function git(path: string, ...args: string[]): Promise<string> {
  const result = await execCommand(["git", "--no-optional-locks", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", "-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "-C", path, ...args]);
  expect(result.code, result.stderr).toBe(0);
  return result.stdout.trim();
}

async function commit(path: string, file: string, contents: string): Promise<string> {
  writeFileSync(join(path, file), contents);
  await git(path, "add", file);
  await git(path, "commit", "-m", file);
  return git(path, "rev-parse", "HEAD");
}

async function fixture(format = "sha1") {
  const path = mkdtempSync(join(tmpdir(), "devhub-integration-"));
  roots.push(path);
  await git(path, "init", "-b", "main", `--object-format=${format}`);
  const base = await commit(path, "common", "base\n");
  return { path, base };
}

async function snapshot(path: string) {
  return {
    refs: await git(path, "for-each-ref", "--format=%(refname) %(objectname)"),
    worktrees: await git(path, "worktree", "list", "--porcelain"),
    head: await git(path, "symbolic-ref", "HEAD"),
    index: readFileSync(join(path, ".git", "index")),
    status: await git(path, "status", "--porcelain=v1", "--untracked-files=all"),
    workingFile: readFileSync(join(path, "common"), "utf8"),
  };
}

test("combines the pinned commits in order and leaves developer state intact on preview and create", async () => {
  const { path, base } = await fixture();
  await git(path, "switch", "-c", "first");
  const first = await commit(path, "first", "pinned\n");
  const advanced = await commit(path, "after-pin", "later\n");
  await git(path, "switch", "-c", "second", base);
  const second = await commit(path, "second", "pinned too\n");
  await git(path, "switch", "main");
  writeFileSync(join(path, "common"), "staged\n");
  await git(path, "add", "common");
  writeFileSync(join(path, "common"), "staged plus unstaged\n");
  writeFileSync(join(path, "untracked"), "keep\n");
  await git(path, "config", "author.name", "Repository author");
  await git(path, "config", "author.email", "repository-author@localhost");
  await git(path, "config", "committer.name", "Repository committer");
  await git(path, "config", "committer.email", "repository-committer@localhost");
  await git(path, "config", "i18n.commitEncoding", "ISO-8859-1");
  const before = await snapshot(path);

  const preview = await combineRevisions(run, path, base, [first, second], true);
  expect(await snapshot(path)).toEqual(before);
  const combined = await combineRevisions(run, path, base, [first, second], false);
  expect(combined).toBe(preview);
  const [firstResult, secondParent] = (await git(path, "show", "-s", "--format=%P", combined)).split(" ");
  expect(secondParent).toBe(second);
  expect(await git(path, "show", "-s", "--format=%P", firstResult!)).toBe(`${base} ${first}`);
  expect(await git(path, "ls-tree", "--name-only", combined)).toBe("common\nfirst\nsecond");
  expect(await git(path, "show", "-s", "--format=%an <%ae>%n%cn <%ce>%n%at%n%ct", combined)).toBe(
    "DevHub <devhub@localhost>\nDevHub <devhub@localhost>\n946684800\n946684800",
  );
  expect(await git(path, "rev-parse", "first")).toBe(advanced);
  expect(readFileSync(join(path, "untracked"), "utf8")).toBe("keep\n");
  expect(await snapshot(path)).toEqual(before);
});

test("reports a conflict without changing refs, index or files", async () => {
  const { path, base } = await fixture();
  await git(path, "switch", "-c", "first");
  const first = await commit(path, "common", "first\n");
  await git(path, "switch", "-c", "second", base);
  const second = await commit(path, "common", "second\n");
  writeFileSync(join(path, "common"), "keep local edit\n");
  writeFileSync(join(path, ".gitattributes"), "common merge=union\n");
  const before = await snapshot(path);

  await expect(combineRevisions(run, path, base, [first, second], true)).rejects.toMatchObject({ code: "integration_conflict", status: 409 });
  expect(await snapshot(path)).toEqual(before);
});

test("combines an independent SHA-256 repository and rejects foreign commits or unresolved refs", async () => {
  const { base } = await fixture();
  const other = await fixture("sha256");
  const tip = await commit(other.path, "other", "other repository\n");
  const combined = await combineRevisions(run, other.path, other.base, [tip], false);
  expect(combined).toHaveLength(64);
  expect(await git(other.path, "show", "-s", "--format=%P", combined)).toBe(`${other.base} ${tip}`);
  await expect(combineRevisions(run, other.path, other.base, [base], false)).rejects.toMatchObject({ code: "invalid_ref" });
  await expect(combineRevisions(run, other.path, other.base, [tip.slice(0, 40)], false)).rejects.toMatchObject({ code: "invalid_ref" });
  await expect(combineRevisions(run, other.path, other.base, ["main"], false)).rejects.toMatchObject({ code: "invalid_ref" });
});
