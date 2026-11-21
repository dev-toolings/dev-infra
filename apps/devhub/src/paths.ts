import { resolve } from "node:path";

/** The DevHub checkout (compose.yml, bin/, VERSION). The only place that knows where this file sits in it. */
export const CHECKOUT_DIR = resolve(import.meta.dir, "../../..");
