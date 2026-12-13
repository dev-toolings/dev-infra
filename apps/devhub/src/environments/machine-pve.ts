import { DevHubError, type Executor } from "@devhub/contracts";

export type PveTarget = { context: string; endpoint: string; node: string; storage: string; vmid: number };
export type PveGuest = { config: Record<string, unknown>; status: "running" | "stopped" };
export type GuestDisk = { slot: string; volume: string; bytes: number };

export const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
const storageName = /^[a-zA-Z][a-zA-Z0-9_-]{0,62}$/;
const power = { K: 1024, M: MiB, G: GiB, T: 1024 * GiB } as const;

export function machineError(message: string, code: string, status = 409): never {
  throw new DevHubError(message, code, status);
}

function invalidPveResponse(): never {
  return machineError("pvecli returned unrecognized infrastructure data", "pvecli_response", 502);
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalidPveResponse();
  return value as Record<string, unknown>;
}

function rows(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) invalidPveResponse();
  return value.map(object);
}

function volumeMatches(volume: string, vmid: number, template: boolean): boolean {
  const [storage, disk, extra] = volume.split(":");
  if (!storage || !storageName.test(storage) || !disk || extra !== undefined) return false;
  const type = template ? "(?:base|vm)" : "vm";
  return new RegExp(`^(?:${vmid}/)?${type}-${vmid}-(?:disk-[0-9]+|cloudinit)(?:\\.(?:raw|qcow2|vmdk))?$`).test(disk);
}

/** Check the volume namespace and reject unowned media, raw devices and detached disks. */
export function readDisks(config: PveGuest["config"], vmid: number, maxDiskGiB: number, storage?: string): GuestDisk[] {
  const disks: GuestDisk[] = [];
  for (const [slot, value] of Object.entries(config).sort(([a], [b]) => a.localeCompare(b))) {
    if (/^(?:unused[0-9]+|hostpci[0-9]+|usb[0-9]+|virtiofs[0-9]+|args|vmstate|hookscript)$/.test(slot)) {
      machineError(`VM has an unsupported attachment in ${slot}`, "machine_disk_mismatch");
    }
    if (!/^(?:(?:scsi|virtio|sata|ide)[0-9]+|efidisk0|tpmstate0)$/.test(slot)) continue;
    if (typeof value !== "string") invalidPveResponse();
    const [device, ...options] = value.split(",");
    const volume = device!.replace(/^file=/, "");
    if (volume === "none" && options.includes("media=cdrom")) continue;
    if (!volumeMatches(volume, vmid, storage === undefined) || (storage && !volume.startsWith(storage + ":"))) {
      machineError(`VM has an unverified volume in ${slot}`, "machine_disk_mismatch");
    }
    const size = options.find((option) => option.startsWith("size="));
    const match = size?.match(/^size=([1-9][0-9]*)([KMGT]?)$/);
    // PVE may omit the size for its generated Cloud-Init CD-ROM.
    const bytes = match
      ? Number(match[1]) * (match[2] ? power[match[2] as keyof typeof power] : 1)
      : size === undefined && /-cloudinit(?:\.[a-z0-9]+)?$/.test(volume) ? 4 * MiB : NaN;
    if (!Number.isSafeInteger(bytes) || disks.some((disk) => disk.volume === volume)) {
      machineError(`VM disk in ${slot} has an unverified size or duplicate volume`, "machine_disk_mismatch");
    }
    disks.push({ slot, volume, bytes });
  }
  if (!disks.some((disk) => /^(?:scsi|virtio|sata|ide)/.test(disk.slot) && disk.volume.includes("-disk-"))) {
    machineError("VM requires an owned system disk", "machine_disk_mismatch");
  }
  if (disks.reduce((total, disk) => total + disk.bytes, 0) > maxDiskGiB * GiB) {
    machineError("VM disks exceed --max-disk-gib", "machine_disk_budget");
  }
  return disks;
}

export class PveMachine {
  constructor(private readonly run: Executor, private readonly target: PveTarget) {}

  private argv(args: string[]): string[] {
    const { context, endpoint, node } = this.target;
    return ["pvecli", "--context", context, "--endpoint", endpoint, "--node", node, "--insecure=false", ...args];
  }

  private async command(args: string[], write = false): Promise<string> {
    const label = args.slice(0, args[1] === "snapshot" ? 3 : 2).join(" ");
    const result = await this.run(this.argv(args), { timeoutMs: write ? 900_000 : 45_000 }).catch(() =>
      machineError(`Could not run pvecli ${label}. Check the installation, selected context and task state.`, "pvecli_failed", 502));
    if (result.code !== 0) {
      machineError(`pvecli ${label} failed (exit ${result.code}). Check the selected context and Proxmox task log.`, "pvecli_failed", 502);
    }
    return result.stdout;
  }

  private async json(args: string[]): Promise<unknown> {
    const output = await this.command([...args, "-o", "json"]);
    try { return JSON.parse(output); }
    catch { return invalidPveResponse(); }
  }

  async locate(): Promise<boolean> {
    const { vmid, node } = this.target;
    const guests = rows(await this.json(["cluster", "resources", "--type", "vm"]));
    const matches = guests.filter((item) => {
      if (!Number.isSafeInteger(item.vmid) || (item.type !== "qemu" && item.type !== "lxc") || typeof item.node !== "string") invalidPveResponse();
      return item.vmid === vmid;
    });
    if (matches.length > 1 || matches.some((item) => item.type !== "qemu" || item.node !== node)) {
      machineError("The VM ID belongs to a different guest or node", "machine_identity");
    }
    return matches.length === 1;
  }

  async show(vmid = this.target.vmid): Promise<PveGuest> {
    const response = object(await this.json(["vm", "show", String(vmid), "--raw"]));
    const config = object(response.config);
    const status = object(response.status);
    if (status.vmid !== vmid) machineError("Proxmox reported a different VM ID", "machine_identity");
    if (config.lock || status.lock) machineError("The Proxmox guest is locked. Check its task log before retrying.", "machine_busy");
    if (status.status !== "running" && status.status !== "stopped") invalidPveResponse();
    return { config, status: status.status };
  }

  async volumes(): Promise<{ volume: string; bytes: number }[]> {
    const { storage, vmid } = this.target;
    const volumes = rows(await this.json(["storage", "content", storage, "--content", "images"]));
    return volumes.filter((row) => {
      if (typeof row.volid !== "string" || !row.volid.startsWith(storage + ":")) invalidPveResponse();
      return row.vmid === vmid || volumeMatches(row.volid, vmid, false);
    }).map((row) => {
      if (typeof row.size !== "number" || !Number.isSafeInteger(row.size) || row.size <= 0) invalidPveResponse();
      return { volume: String(row.volid), bytes: row.size };
    });
  }

  async assertNoSnapshots(): Promise<void> {
    const snapshots = rows(await this.json(["vm", "snapshot", "ls", String(this.target.vmid)]));
    if (snapshots.some((entry) => entry.name !== "current")) {
      machineError("VM snapshots prevent automatic deletion", "machine_disk_mismatch");
    }
  }

  async clone(template: number, name: string, marker: string): Promise<void> {
    await this.command(["vm", "clone", String(template), "--newid", String(this.target.vmid), "--name", name,
      "--description", marker, "--storage", this.target.storage, "--full", "--yes"], true);
  }

  async configure(cores: number, memoryMiB: number): Promise<void> {
    await this.command(["vm", "set", String(this.target.vmid), "--cores", String(cores),
      "--memory", String(memoryMiB), "--balloon", "0", "--yes"], true);
  }

  async start(): Promise<void> {
    await this.command(["vm", "start", String(this.target.vmid), "--yes"], true);
  }

  async shutdown(): Promise<void> {
    await this.command(["vm", "shutdown", String(this.target.vmid), "--shutdown-timeout", "60s", "--yes"], true);
  }

  async remove(): Promise<void> {
    await this.command(["vm", "rm", String(this.target.vmid), "--purge=false", "--yes"], true);
  }

  ipLookup(): string[] { return this.argv(["vm", "ip", String(this.target.vmid)]); }
}
