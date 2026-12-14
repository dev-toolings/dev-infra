import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

type Copy = { target: string; source: string };

/**
 * Lists the `git status --porcelain=v1 --untracked-files=all --ignored` entries that block worktree removal.
 * A recipe local file still identical to its source is DevHub's own copy and loses nothing on removal;
 * an edited copy, or one whose source is gone, still blocks.
 */
export function removalBlockers(status: string, worktree: string, copies: Copy[]): string[] {
  const sources = new Map(copies.map((copy) => [copy.target, copy.source]));
  const unchanged = (target: string) => {
    const source = sources.get(target);
    if (!source) return false;
    try { return readFileSync(join(worktree, target)).equals(readFileSync(source)); } catch { return false; }
  };
  const blockers = status.split("\n").filter(Boolean).filter((line) => !(/^(\?\?|!!) /.test(line) && unchanged(line.slice(3))));
  for (const { target } of copies) {
    if (existsSync(join(worktree, target)) && !unchanged(target) && !blockers.some((line) => line.slice(3) === target)) blockers.push(`local ${target}`);
  }
  return blockers;
}
