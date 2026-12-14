import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removalBlockers } from "./worktree-changes";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "devhub-worktree-changes-")); dirs.push(root);
  const worktree = join(root, "worktree"), sources = join(root, "sources");
  mkdirSync(join(worktree, "ops"), { recursive: true }); mkdirSync(sources);
  writeFileSync(join(sources, "overlay.yml"), "services: {}\n");
  writeFileSync(join(worktree, "ops", "overlay.yml"), "services: {}\n");
  return { worktree, copies: [{ target: "ops/overlay.yml", source: join(sources, "overlay.yml") }] };
}

test("an unchanged recipe local file does not block worktree removal", () => {
  const f = fixture();
  expect(removalBlockers("?? ops/overlay.yml\n", f.worktree, f.copies)).toEqual([]);
});

test("an edited local file, another untracked file or an ignored file still blocks", () => {
  const f = fixture();
  expect(removalBlockers("?? notes.txt\n!! vendor/\n", f.worktree, f.copies)).toEqual(["?? notes.txt", "!! vendor/"]);
  writeFileSync(join(f.worktree, "ops", "overlay.yml"), "services: { edited: {} }\n");
  expect(removalBlockers("?? ops/overlay.yml\n", f.worktree, f.copies)).toEqual(["?? ops/overlay.yml"]);
  expect(removalBlockers("", f.worktree, f.copies)).toEqual(["local ops/overlay.yml"]);
});

test("an ignored directory blocks unless it holds only unchanged local files", () => {
  const f = fixture();
  expect(removalBlockers("!! ops/\n", f.worktree, f.copies)).toEqual([]);
  writeFileSync(join(f.worktree, "ops", "cache.bin"), "x");
  expect(removalBlockers("!! ops/\n", f.worktree, f.copies)).toEqual(["!! ops/"]);
});
