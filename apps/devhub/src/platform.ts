import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { DevHubError, type ExecResult } from "@devhub/contracts";

/** The only place that knows what Linux and macOS do differently. */
const MACOS = process.platform === "darwin";

/** Tells a process from a later one that reuses its PID. */
export type ProcessIdentity = { start: string; boot: string; namespace: number };

function systemTool(argv: [string, ...string[]]): { code: number; stdout: string } {
  const result = spawnSync(argv[0], argv.slice(1), { encoding: "utf8", timeout: 5_000, env: { LC_ALL: "C", TZ: "UTC" } });
  if (result.error || result.status === null) throw new Error(`${argv[0]} is unavailable`);
  return { code: result.status, stdout: result.stdout.trim() };
}

let macBoot: string | undefined;
export function bootId(): string {
  const boot = MACOS ? macBoot ??= systemTool(["/usr/sbin/sysctl", "-n", "kern.bootsessionuuid"]).stdout
    : readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  if (!/^[\da-f-]{36}$/i.test(boot)) throw new Error("The boot identity is unavailable");
  return boot;
}

/** macOS has no PID namespaces: every process shares one. */
export function pidNamespace(): number {
  return MACOS ? 0 : statSync("/proc/self/ns/pid").ino;
}

/** Start time of a process, or undefined when it is gone. Throws when the system cannot tell. */
export function processStart(pid: number): string | undefined {
  let start: string | undefined;
  if (MACOS) {
    const { code, stdout } = systemTool(["/bin/ps", "-o", "lstart=", "-p", String(pid)]);
    if (code !== 0 && !stdout) return undefined;
    start = String(Date.parse(`${stdout} UTC`));
  } else {
    let stat: string;
    try { stat = readFileSync(`/proc/${pid}/stat`, "utf8"); } catch (error) {
      if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
      throw error;
    }
    start = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/)[19];
  }
  if (!start || !/^\d+$/.test(start)) throw new Error("The process start time is unavailable");
  return start;
}

export function processIdentity(): ProcessIdentity {
  const start = processStart(process.pid), namespace = pidNamespace();
  if (!start || !Number.isSafeInteger(namespace)) throw new Error("The process identity is unavailable");
  return { start, boot: bootId(), namespace };
}

/**
 * Lists the TCP listeners of the host; read its result with listeningPorts. On macOS, lsof sees only this user's
 * processes, Docker's published ports included. netstat sees all, but prints nothing when Bun starts it.
 */
export const LISTENERS_COMMAND = MACOS ? ["/usr/sbin/lsof", "-nP", "-iTCP", "-sTCP:LISTEN", "-Fn"] : ["ss", "-H", "-ltn"];

/** Undefined when the inventory failed: an empty set would say that every port is free. */
export function listeningPorts({ code, stdout, stderr }: ExecResult, macos = MACOS): Set<number> | undefined {
  // lsof exits 1 when nothing listens.
  if (code !== 0 && !(macos && code === 1 && !stdout && !stderr)) return undefined;
  const pattern = macos ? /^n\S*:(\d+)$/gm : /:(\d+)(?:\s|$)/gm;
  return new Set([...stdout.matchAll(pattern)].map((match) => Number(match[1])).filter((port) => port > 0 && port < 65536));
}

/** Both tools take the same flock(2) lock, exit 75 when it is held, and release it when they die. */
export const lockCommand = (file: string, waitSeconds: number): string[] => MACOS
  ? ["/usr/bin/lockf", "-k", "-s", "-t", String(waitSeconds), file]
  : ["flock", "--conflict-exit-code", "75", "--timeout", String(waitSeconds), file];

/** On macOS the engine runs in a virtual machine: its data directory is not on the host, but its disk image is in the user's home. */
export const engineStorage = (dockerRoot: string): string => MACOS ? homedir() : dockerRoot;

/** Native components are systemd user services. */
export const supportsNative = (platform: NodeJS.Platform = process.platform): boolean => platform === "linux";
export function assertNativeSupported(platform?: NodeJS.Platform): void {
  if (!supportsNative(platform)) throw new DevHubError("Native mode needs Linux with systemd; on this machine, run the project in Docker", "native_unsupported", 409);
}
