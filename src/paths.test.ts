import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { CHECKOUT_DIR } from "./paths";

// Protected paths and mounts rely on it: a wrong value fails silently, so a move of this file must fail here.
test("CHECKOUT_DIR is the DevHub checkout", () => {
  for (const file of ["VERSION", "compose.yml", "bin/devhub"]) expect(existsSync(join(CHECKOUT_DIR, file))).toBe(true);
});
