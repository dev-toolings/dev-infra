import { join, resolve } from "node:path";

/** The DevHub checkout (compose.yml, bin/, VERSION). The only place that knows where this file sits in it. */
export const CHECKOUT_DIR = resolve(import.meta.dir, "../../..");
/** The entry point that child processes and the systemd timer run. */
export const MAIN_FILE = join(import.meta.dir, "main.ts");
