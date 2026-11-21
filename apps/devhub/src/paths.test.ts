import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { CHECKOUT_DIR, MAIN_FILE } from "./paths";

// Protected paths, mounts, the dev API and the systemd timer rely on them: a wrong value fails
// silently, so a move of these files must fail here.
test("CHECKOUT_DIR is the DevHub checkout and MAIN_FILE its entry point", () => {
  for (const file of ["VERSION", "compose.yml", "bin/devhub"]) expect(existsSync(join(CHECKOUT_DIR, file))).toBe(true);
  expect(existsSync(MAIN_FILE)).toBe(true);
  expect(MAIN_FILE.startsWith(CHECKOUT_DIR)).toBe(true);
});
