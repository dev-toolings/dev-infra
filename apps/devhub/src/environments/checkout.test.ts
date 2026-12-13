import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guardExecutor } from "../guard";
import { execCommand } from "../runtime/executor";
import { checkoutRoot, inspectCheckout } from "./checkout";

const roots: string[] = [];
const run = guardExecutor(execCommand);
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

async function git(path: string, ...args: string[]): Promise<string> {
  const result = await execCommand(["git", "--no-optional-locks", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", "-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "-C", path, ...args]);
  expect(result.code, result.stderr).toBe(0);
  return result.stdout.trim();
}

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "devhub-checkout-")));
  roots.push(root);
  const source = join(root, "source"), path = join(root, "linked checkout");
  mkdirSync(source);
  await git(source, "init", "-b", "main");
  writeFileSync(join(source, "staged"), "base\n");
  writeFileSync(join(source, "unstaged"), "base\n");
  await git(source, "add", "--all");
  await git(source, "commit", "-m", "base");
  const sha = await git(source, "rev-parse", "HEAD");
  return { root, source, path, sha };
}

test("inspects a canonical nested worktree and preserves staged, unstaged and untracked files", async () => {
  const { root, source, path, sha } = await fixture();
  await git(source, "worktree", "add", "-b", "agent/topic", path);
  const alias = join(root, "alias");
  symlinkSync(path, alias);
  mkdirSync(join(path, "nested"));
  const nested = join(alias, "nested");
  expect(await checkoutRoot(run, nested)).toBe(path);
  expect(await inspectCheckout(run, source, nested)).toEqual({ path, branch: "agent/topic", sha, dirty: false });

  writeFileSync(join(path, "staged"), "staged edit\n");
  await git(path, "add", "staged");
  writeFileSync(join(path, "unstaged"), "unstaged edit\n");
  writeFileSync(join(path, "untracked"), "untracked edit\n");
  const index = await git(path, "rev-parse", "--path-format=absolute", "--git-path", "index");
  const indexBefore = readFileSync(index);
  const mtimeBefore = statSync(index).mtimeMs;
  expect(await inspectCheckout(run, source, nested)).toEqual({ path, branch: "agent/topic", sha, dirty: true });
  expect(readFileSync(index)).toEqual(indexBefore);
  expect(statSync(index).mtimeMs).toBe(mtimeBefore);
  expect(await git(path, "show", ":staged")).toBe("staged edit");
  expect(readFileSync(join(path, "unstaged"), "utf8")).toBe("unstaged edit\n");
  expect(readFileSync(join(path, "untracked"), "utf8")).toBe("untracked edit\n");
  expect(await git(path, "symbolic-ref", "HEAD")).toBe("refs/heads/agent/topic");
});

test("accepts detached HEAD and rejects a separate checkout with the same commit", async () => {
  const { root, source, path, sha } = await fixture();
  await git(source, "worktree", "add", "--detach", path, sha);
  expect(await inspectCheckout(run, source, path)).toEqual({ path, branch: "HEAD", sha, dirty: false });
  expect(await inspectCheckout(run, path, source)).toEqual({ path: source, branch: "main", sha, dirty: false });

  const clone = join(root, "clone");
  await git(root, "clone", "--shared", source, clone);
  expect(await git(clone, "rev-parse", "HEAD")).toBe(sha);
  await expect(inspectCheckout(run, source, clone)).rejects.toMatchObject({ code: "checkout_mismatch", status: 409 });
});
