import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

type Copy = { target: string; source: string };

/**
 * Lists the `git status --porcelain=v1 --untracked-files=all --ignored=matching` entries that block worktree removal.
 * A recipe local file still identical to its source is DevHub's own copy and loses nothing on removal;
 * an edited copy, or one whose source is gone, still blocks.
 */
export function removalBlockers(status: string, worktree: string, copies: Copy[]): string[] {
  const same = new Set(unchangedCopies(worktree, copies));
  const unchanged = (target: string) => same.has(target);
  // `--ignored=matching` reports an ignored directory once: it is harmless only if it holds nothing but unchanged copies.
  const onlyCopies = (dir: string): boolean => {
    try {
      return readdirSync(join(worktree, dir), { withFileTypes: true }).every((item) =>
        item.isDirectory() ? onlyCopies(`${dir}${item.name}/`) : unchanged(dir + item.name));
    } catch { return false; }
  };
  const harmless = (path: string) => path.endsWith("/") ? onlyCopies(path) : unchanged(path);
  const blockers = status.split("\n").filter(Boolean).filter((line) => !(/^(\?\?|!!) /.test(line) && harmless(line.slice(3))));
  for (const { target } of copies) {
    if (existsSync(join(worktree, target)) && !unchanged(target) && !blockers.some((line) => line.slice(3) === target)) blockers.push(`local ${target}`);
  }
  return blockers;
}

/** Targets of recipe local files that still match their source byte for byte. */
export function unchangedCopies(worktree: string, copies: Copy[]): string[] {
  return copies.filter(({ target, source }) => {
    try { return readFileSync(join(worktree, target)).equals(readFileSync(source)); } catch { return false; }
  }).map(({ target }) => target);
}
