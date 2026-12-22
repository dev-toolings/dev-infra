import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { featureLock } from "./environments/lock";
import { assertNativeSupported, bootId, engineStorage, LISTENERS_COMMAND, listeningPorts, processIdentity, processStart } from "./platform";
import { execCommand } from "./runtime/executor";

// These run the tools of the host: they are what proves that Linux and macOS both work.
test("a process keeps one identity while it lives and has none once it is gone", async () => {
  const child = Bun.spawn(["sleep", "30"]);
  const start = processStart(child.pid);
  expect(start).toMatch(/^\d+$/);
  expect(processStart(child.pid)).toBe(start);
  child.kill("SIGKILL"); await child.exited;
  expect(processStart(child.pid)).toBeUndefined();
  expect(processIdentity()).toMatchObject({ start: processStart(process.pid), boot: bootId() });
});

test("listeners are read from ss and lsof, and a failed inventory is not an empty one", () => {
  const read = (stdout: string, macos: boolean, code = 0, stderr = "") => listeningPorts({ code, stdout, stderr }, macos);
  expect(read("LISTEN 0 128 127.0.0.1:5432 0.0.0.0:*\nLISTEN 0 128 [::1]:8025 [::]:*\n", false)).toEqual(new Set([5432, 8025]));
  expect(read("p746\nf6\nn*:7000\nf7\nn[::1]:8025\np9\nf3\nn127.0.0.1:5432\n", true)).toEqual(new Set([7000, 8025, 5432]));
  expect(read("", true, 1)).toEqual(new Set());
  expect(read("", true, 1, "lsof: no permission")).toBeUndefined();
  expect(read("", false, 1)).toBeUndefined();
});

// The isolated harness forbids live inspection tools on Linux, where ss comes from PATH.
test.skipIf(process.platform !== "darwin")("the listener command of macOS sees a real listener", async () => {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try { expect(listeningPorts(await execCommand(LISTENERS_COMMAND))!.has((server.address() as AddressInfo).port)).toBe(true); }
  finally { server.close(); }
});

test("a feature lock excludes a second holder and is free again afterwards", async () => {
  const directory = mkdtempSync(join(tmpdir(), "devhub-lock-"));
  try {
    await featureLock(directory, "one", async () => {
      await expect(featureLock(directory, "one", () => {})).rejects.toMatchObject({ code: "operation_busy" });
    });
    expect(await featureLock(directory, "one", () => "free")).toBe("free");
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("free space is measured on a path that exists on this host", () => {
  if (process.platform === "darwin") expect(engineStorage("/var/lib/docker")).not.toBe("/var/lib/docker");
  else expect(engineStorage("/var/lib/docker")).toBe("/var/lib/docker");
});

test("native mode is refused outside Linux", () => {
  expect(() => assertNativeSupported("linux")).not.toThrow();
  expect(() => assertNativeSupported("darwin")).toThrow("run the project in Docker");
});
