import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Executor } from "@devhub/contracts";
import { Catalog } from "../catalog";
import { GiB } from "./machine-pve";
import { MissionMachines, type MachineInput } from "./machine";

const id = "ef-0123456789abcdef0123456789abcdef";
const sha = "a".repeat(40);
const target = { context: "trial", endpoint: "https://pve.example.test:8006", node: "lab", storage: "disposable", vmid: 9101 };
const input: MachineInput = { ...target, id, template: 9000, cores: 4, memoryMiB: 4096, maxDiskGiB: 12 };
const name = `devhub-${id}`;
const systemDisk = "disposable:vm-9101-disk-0";
const cloudDisk = "disposable:vm-9101-cloudinit";
const prefix = ["pvecli", "--context", target.context, "--endpoint", target.endpoint, "--node", target.node, "--insecure=false"];
const callsBeforeWrite = ["vm clone", "vm set", "vm start", "vm shutdown", "vm rm"];

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "devhub-machine-"));
  const stateDir = join(root, "state"), infraDir = join(root, "infra");
  const catalog = new Catalog({ stateDir, infraDir });
  catalog.putRecord("feature_environments", id, {
    id, project: "demo", feature: "trial", mission: "Verify the network path", profile: "tests", desired: "running",
    repos: [{ name: "app", sha, prepared: true, source: "/private/path", path: "/private/worktree" }],
  });
  const host = {
    template: {
      template: 1, name: "base", sockets: 1, cores: 1, memory: 1024,
      scsi0: "archive:base-9000-disk-0,size=8G", ide2: "archive:vm-9000-cloudinit,media=cdrom",
    } as Record<string, unknown>,
    guest: undefined as { config: Record<string, unknown>; status: "running" | "stopped" } | undefined,
    volumes: [] as { vmid: number; volid: string; size: number }[],
    snapshot: false, otherNode: false,
    failAfter: undefined as string | undefined,
    replaceAfter: undefined as string | undefined,
  };
  const calls: string[][] = [];
  const writes = () => calls.map((argv) => argv.slice(0, 2).join(" ")).filter((action) => callsBeforeWrite.includes(action));
  const run: Executor = async (argv) => {
    expect(argv.slice(0, prefix.length)).toEqual(prefix);
    const args = argv.slice(prefix.length), [group, verb, vmid] = args;
    calls.push(args);
    const action = [group, verb].join(" ");
    const result = (data?: unknown) => ({ code: 0, stdout: data === undefined ? "" : JSON.stringify(data), stderr: "" });
    const option = (flag: string) => args[args.indexOf(flag) + 1];
    switch (action) {
      case "cluster resources":
        expect(args).toEqual(["cluster", "resources", "--type", "vm", "-o", "json"]);
        return result(host.guest ? [{ vmid: target.vmid, type: "qemu", node: host.otherNode ? "other" : "lab" }] : []);
      case "storage content":
        expect(args).toEqual(["storage", "content", target.storage, "--content", "images", "-o", "json"]);
        return result(host.volumes);
      case "vm show": {
        expect(args.slice(3)).toEqual(["--raw", "-o", "json"]);
        const guest = vmid === String(input.template) ? { config: host.template, status: "stopped" } : host.guest;
        if (!guest) throw new Error("Unplanned VM read");
        return result({ config: guest.config, status: { vmid: Number(vmid), status: guest.status } });
      }
      case "vm snapshot":
        expect(args).toEqual(["vm", "snapshot", "ls", String(target.vmid), "-o", "json"]);
        return result(host.snapshot ? [{ name: "changed" }, { name: "current" }] : [{ name: "current" }]);
      case "vm clone":
        expect(args).toEqual(["vm", "clone", String(input.template), "--newid", String(target.vmid), "--name", name,
          "--description", expect.stringMatching(/^devhub-mission:[a-f0-9-]{36}$/), "--storage", target.storage, "--full", "--yes"]);
        host.guest = {
          config: { name, description: option("--description"), sockets: 1, cores: 1, memory: 1024,
            scsi0: `${systemDisk},size=8G`, ide2: `${cloudDisk},media=cdrom` },
          status: "stopped",
        };
        host.volumes = [
          { vmid: target.vmid, volid: systemDisk, size: 8 * GiB },
          { vmid: target.vmid, volid: cloudDisk, size: 4 * 1024 ** 2 },
        ];
        break;
      case "vm set":
        expect(args).toEqual(["vm", "set", String(target.vmid), "--cores", "4", "--memory", "4096", "--balloon", "0", "--yes"]);
        Object.assign(host.guest!.config, { cores: 4, memory: 4096, balloon: 0 });
        break;
      case "vm start":
        expect(args).toEqual(["vm", "start", String(target.vmid), "--yes"]);
        host.guest!.status = "running";
        break;
      case "vm shutdown":
        expect(args).toEqual(["vm", "shutdown", String(target.vmid), "--shutdown-timeout", "60s", "--yes"]);
        host.guest!.status = "stopped";
        break;
      case "vm rm":
        expect(args).toEqual(["vm", "rm", String(target.vmid), "--purge=false", "--yes"]);
        host.guest = undefined;
        host.volumes = host.volumes.filter((volume) => volume.vmid !== target.vmid);
        break;
      default:
        throw new Error("Unplanned command");
    }
    if (action === host.replaceAfter) host.guest!.config.description = "different owner";
    if (action === host.failAfter) return { code: 1, stdout: "", stderr: "private token must not escape" };
    return result();
  };
  const machines = () => new MissionMachines({ catalog, run, stateDir });
  return { host, calls, writes, machines, catalog, close() { catalog.close(); rmSync(root, { recursive: true, force: true }); } };
}

test("plans locally and keeps create inert without explicit consent", async () => {
  const f = fixture();
  try {
    expect(await f.machines().create(input, false)).toEqual(f.machines().plan(input));
    expect(f.machines().plan(input)).toMatchObject({
      applied: false, clone: "full", assignment: { mission: "Verify the network path", repos: [{ name: "app", sha }] },
    });
    expect(f.calls).toEqual([]);
    expect(f.catalog.listRecords("mission_machines")).toEqual([]);
    expect(() => f.machines().plan({ ...input, cores: 9 })).toThrow("Cores must be an integer");
    expect(() => f.machines().plan({ ...input, vmid: input.template })).toThrow("must differ");
    expect(() => f.machines().plan({ ...input, endpoint: "https://user:test@pve.example.test" })).toThrow("without credentials");
  } finally { f.close(); }
});

test("confirms separate deletion of the full clone and its exact owned disk inventory", async () => {
  const f = fixture();
  try {
    const first = await f.machines().create(input, true);
    expect(first).toMatchObject({ applied: true, phase: "ready", state: "running", access: { guestIpCommand: [...prefix, "vm", "ip", String(target.vmid)] } });
    const current = await f.machines().status(id);
    expect(current).toMatchObject({ phase: "ready", state: "running", disks: [{ slot: "ide2", volume: cloudDisk }, { slot: "scsi0", volume: systemDisk }] });
    expect(current.deleteConfirmation).toMatch(/^delete-disks\/lab\/9101\/[a-f0-9-]{36}$/);
    expect(await f.machines().destroy(id, false)).toMatchObject({ applied: false, state: "unchecked" });
    await expect(f.machines().destroy(id, true, String(input.vmid))).rejects.toMatchObject({ code: "machine_confirmation" });
    expect(f.writes()).toEqual(["vm clone", "vm set", "vm start"]);

    f.host.volumes.push({ vmid: 9999, volid: "disposable:vm-9999-disk-0", size: GiB });
    const destroyed = await f.machines().destroy(id, true, current.deleteConfirmation);
    expect(destroyed).toMatchObject({ applied: true, phase: "destroyed", state: "absent" });
    expect(await f.machines().destroy(id, true, current.deleteConfirmation)).toEqual(destroyed);
    expect(f.writes()).toEqual(["vm clone", "vm set", "vm start", "vm shutdown", "vm rm"]);
    expect(f.host.volumes.map(({ vmid }) => vmid)).toEqual([9999]);
    expect(f.host.template).toMatchObject({ template: 1, memory: 1024 });
  } finally { f.close(); }
});

test("resumes a clone and deletion after pvecli reports a failure following the remote mutation", async () => {
  const f = fixture();
  try {
    f.host.failAfter = "vm clone";
    await expect(f.machines().create(input, true)).rejects.toThrow("pvecli vm clone failed (exit 1)");
    expect((await f.machines().status(id)).phase).toBe("cloning");
    await expect(f.machines().create({ ...input, storage: "different" }, true)).rejects.toMatchObject({ code: "machine_record_conflict" });
    f.host.failAfter = undefined;
    await f.machines().create(input, true);
    const created = await f.machines().status(id);
    await f.machines().create(input, true);
    expect(f.writes()).toEqual(["vm clone", "vm set", "vm start"]);
    f.host.failAfter = "vm rm";
    await expect(f.machines().destroy(id, true, created.deleteConfirmation)).rejects.toThrow("pvecli vm rm failed (exit 1)");
    expect((await f.machines().status(id)).phase).toBe("deleting");
    expect((await f.machines().destroy(id, true, created.deleteConfirmation)).phase).toBe("destroyed");
    expect(f.writes()).toEqual(["vm clone", "vm set", "vm start", "vm shutdown", "vm rm"]);
  } finally { f.close(); }
});

test("refuses a pre-existing guest and allocations beyond the selected disk budget", async () => {
  const f = fixture();
  try {
    f.host.guest = { config: { name }, status: "stopped" };
    await expect(f.machines().create(input, true)).rejects.toMatchObject({ code: "machine_identity" });
    f.host.guest = undefined;
    await expect(f.machines().create({ ...input, maxDiskGiB: 8 }, true)).rejects.toMatchObject({ code: "machine_disk_budget" });
    f.host.template.scsi0 = "archive:base-9200-disk-0,size=8G";
    await expect(f.machines().create(input, true)).rejects.toMatchObject({ code: "machine_disk_mismatch" });
    expect(f.writes()).toEqual([]);
    expect(f.catalog.listRecords("mission_machines")).toEqual([]);
  } finally { f.close(); }
});

test("refuses a moved guest, changed marker, changed disk and snapshot before cleanup", async () => {
  const f = fixture();
  try {
    await f.machines().create(input, true);
    const created = await f.machines().status(id);
    const config = f.host.guest!.config;
    async function blocked(code: string) {
      await expect(f.machines().destroy(id, true, created.deleteConfirmation)).rejects.toMatchObject({ code });
    }
    f.host.otherNode = true;
    await blocked("machine_identity");
    f.host.otherNode = false;
    const marker = config.description;
    config.description = "other VM with the same ID and name";
    await expect(f.machines().status(id)).rejects.toMatchObject({ code: "machine_identity" });
    await blocked("machine_identity");
    config.description = marker;
    config.scsi0 = "disposable:vm-9101-disk-1,size=8G";
    await blocked("machine_disk_mismatch");
    config.scsi0 = `${systemDisk},size=8G`;
    f.host.volumes.push({ vmid: target.vmid, volid: "disposable:vm-9101-disk-1", size: GiB });
    await blocked("machine_disk_mismatch");
    f.host.volumes.pop();
    f.host.snapshot = true;
    await blocked("machine_disk_mismatch");
    expect(f.writes()).toEqual(["vm clone", "vm set", "vm start"]);
  } finally { f.close(); }
});

test("checks identity again after configuration and after graceful shutdown", async () => {
  const f = fixture();
  try {
    f.host.replaceAfter = "vm set";
    await expect(f.machines().create(input, true)).rejects.toMatchObject({ code: "machine_identity" });
    expect(f.writes()).toEqual(["vm clone", "vm set"]);
    f.host.guest!.config.description = f.calls.find((args) => args[1] === "clone")?.[8];
    f.host.replaceAfter = "vm shutdown";
    await f.machines().create(input, true);
    const created = await f.machines().status(id);
    await expect(f.machines().destroy(id, true, created.deleteConfirmation)).rejects.toMatchObject({ code: "machine_identity" });
    expect(f.writes()).toEqual(["vm clone", "vm set", "vm start", "vm shutdown"]);
  } finally { f.close(); }
});
