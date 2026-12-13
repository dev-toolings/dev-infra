import { realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";
import { DevHubError, type Executor } from "@devhub/contracts";
import { gitObjectId, gitRun } from "../git";

const gitOptions = { timeoutMs: 120_000, maxOutputBytes: 1_048_576 };

async function gitRead(run: Executor, path: string, args: string[], message: string): Promise<string> {
  const result = await gitRun(run, ["-C", path, ...args], gitOptions);
  if (result.code !== 0) throw new DevHubError(message, "invalid_checkout", 409);
  return result.stdout;
}

function existingPath(path: string): string | undefined {
  if (!isAbsolute(path)) return undefined;
  try { return realpathSync(path); } catch { return undefined; }
}

export async function checkoutRoot(run: Executor, path: string): Promise<string> {
  const directory = existingPath(resolve(path));
  if (!directory || !statSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
    throw new DevHubError("The checkout directory does not exist", "invalid_checkout", 409);
  }
  const output = await gitRead(run, directory, ["rev-parse", "--show-toplevel"], "Cannot resolve the Git worktree root");
  const root = existingPath(output.replace(/\n$/, ""));
  if (!root || (directory !== root && !directory.startsWith(root + sep))) {
    throw new DevHubError("Cannot verify the Git worktree root", "invalid_checkout", 409);
  }
  return root;
}

async function commonDirectory(run: Executor, path: string): Promise<string> {
  const output = await gitRead(run, path, ["rev-parse", "--path-format=absolute", "--git-common-dir"], "Cannot identify the shared Git directory");
  const common = existingPath(output.replace(/\n$/, ""));
  if (!common) throw new DevHubError("Cannot verify the shared Git directory", "invalid_checkout", 409);
  return common;
}

export async function inspectCheckout(run: Executor, source: string, path: string): Promise<{ path: string; branch: string; sha: string; dirty: boolean }> {
  const root = await checkoutRoot(run, path);
  const [sourceCommon, rootCommon] = await Promise.all([commonDirectory(run, source), commonDirectory(run, root)]);
  if (sourceCommon !== rootCommon) throw new DevHubError("The checkout does not belong to the declared repository", "checkout_mismatch", 409);

  const worktrees = await gitRead(run, source, ["worktree", "list", "--porcelain", "-z"], "Cannot list registered Git worktrees");
  const registration = worktrees.split("\0\0").map((record) => record.split("\0")).find(([header]) =>
    header?.startsWith("worktree ") && existingPath(header.slice(9)) === root);
  if (!registration || registration.some((field) => field.startsWith("prunable"))) {
    throw new DevHubError("The checkout is not registered in the declared repository", "checkout_mismatch", 409);
  }

  const status = await gitRead(run, root, ["status", "--porcelain=v2", "-z", "--branch", "--no-ahead-behind", "--untracked-files=normal"], "Cannot read checkout changes");
  const records = status.split("\0");
  const oidPrefix = "# branch.oid ", headPrefix = "# branch.head ";
  const sha = records.find((field) => field.startsWith(oidPrefix))?.slice(oidPrefix.length);
  const head = records.find((field) => field.startsWith(headPrefix))?.slice(headPrefix.length);
  if (!sha || !gitObjectId.test(sha) || !head) throw new DevHubError("The checkout has no valid Git revision", "invalid_checkout", 409);
  const dirty = records.some((field) => field && !field.startsWith("# "));
  return { path: root, branch: head === "(detached)" ? "HEAD" : head, sha, dirty };
}
