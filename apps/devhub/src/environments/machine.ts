import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { CatalogPort, Environment, Executor } from "@devhub/contracts";
import { GiB, machineError, PveMachine, readDisks, type GuestDisk, type PveGuest, type PveTarget } from "./machine-pve";
import { featureLock } from "./lock";

const registry = "mission_machines";
const featureRegistry = "feature_environments";
const featureId = /^ef-[a-f0-9]{32}$/;
const pveName = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/;
const gitSha = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;

export type MachineInput = PveTarget & {
  id: string;
  template: number;
  cores: number;
  memoryMiB: number;
  maxDiskGiB: number;
};

type Mission = {
  project: string;
  feature: string;
  mission: string;
  profile?: Environment["profile"];
  repos: { name: string; sha: string }[];
};
type MachinePlan = { input: MachineInput; name: string; assignment: Mission };
type Phase = "cloning" | "provisioning" | "ready" | "deleting" | "destroyed";
type RecordEntry = MachinePlan & { identity: string; phase: Phase; templateDisks: GuestDisk[]; disks?: GuestDisk[] };

function invalid(message: string): never { return machineError(message, "invalid_machine_input", 400); }

function idFor(value: string): string {
  if (!featureId.test(value)) invalid("Select a feature environment ID");
  return value;
}

function numberInRange(value: number, label: string, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) invalid(`${label} must be an integer from ${min} to ${max}`);
  return value;
}

function endpointOrigin(endpoint: string): string {
  const url = URL.parse(endpoint);
  if (!url || url.protocol !== "https:" || url.username || url.password ||
    (endpoint !== url.origin && endpoint !== url.origin + "/")) {
    invalid("--endpoint must be a canonical HTTPS origin without credentials or a path");
  }
  return url.origin;
}

function normalize(input: MachineInput): MachineInput {
  const { id, context, endpoint, node, template, vmid, storage, cores, memoryMiB, maxDiskGiB } = input;
  if (![context, node].every((value) => typeof value === "string" && pveName.test(value))) invalid("Select a valid pvecli context and Proxmox node");
  if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,62}$/.test(storage)) invalid("Select a valid Proxmox storage ID");
  if (vmid === template) invalid("The target VM ID must differ from the template VM ID");
  return {
    id: idFor(id), context, endpoint: endpointOrigin(endpoint), node, storage,
    template: numberInRange(template, "Template VM ID", 100, 999_999_999),
    vmid: numberInRange(vmid, "Target VM ID", 100, 999_999_999),
    cores: numberInRange(cores, "Cores", 1, 8),
    memoryMiB: numberInRange(memoryMiB, "Memory in MiB", 512, 16_384),
    maxDiskGiB: numberInRange(maxDiskGiB, "Disk budget in GiB", 1, 128),
  };
}

function confirmation(entry: RecordEntry): string {
  return `delete-disks/${entry.input.node}/${entry.input.vmid}/${entry.identity}`;
}

function configured(guest: PveGuest, input: MachineInput): boolean {
  const { cores, memory, balloon } = guest.config;
  return String(cores) === String(input.cores) && String(memory) === String(input.memoryMiB) && String(balloon) === "0";
}

function assertCpuTopology(guest: PveGuest): void {
  const { sockets = 1, vcpus = 0 } = guest.config;
  if (String(sockets) !== "1" || String(vcpus) !== "0") {
    machineError("VM requires one CPU socket and the default vCPU count", "machine_cpu_topology");
  }
}

function sameDisks(left: GuestDisk[], right: GuestDisk[]): boolean {
  return left.length === right.length && left.every(({ slot, volume, bytes }, index) =>
    slot === right[index]?.slot && volume === right[index]?.volume && bytes === right[index]?.bytes);
}

function assertFree(volumes: { volume: string }[]): void {
  if (volumes.length) machineError("Target VM ID has existing volumes. Inspect the selected storage before retrying.", "machine_disk_mismatch");
}

export class MissionMachines {
  constructor(private readonly options: { catalog: CatalogPort; run: Executor; stateDir: string }) {}

  private entry(id: string): RecordEntry {
    return this.options.catalog.getRecord<RecordEntry>(registry, idFor(id)) ??
      machineError("No VM trial is recorded for this feature", "machine_not_found", 404);
  }

  private save(entry: RecordEntry): void {
    this.options.catalog.putRecord(registry, entry.input.id, entry);
  }

  private buildPlan(input: MachineInput): MachinePlan {
    const feature = this.options.catalog.getRecord<Environment>(featureRegistry, input.id);
    if (!feature || feature.desired === "destroyed" || !feature.mission?.trim()) {
      machineError("Select an existing, retained feature with a recorded mission", "machine_mission_missing");
    }
    if (!feature.repos.length || feature.repos.some(({ prepared, removed, sha }) => !prepared || removed || !gitSha.test(sha))) {
      machineError("Prepare all feature checkouts before creating a mission VM", "machine_mission_missing");
    }
    return {
      input,
      name: `devhub-${input.id}`,
      assignment: {
        project: feature.project, feature: feature.feature, mission: feature.mission,
        ...(feature.profile ? { profile: feature.profile } : {}),
        repos: feature.repos.map(({ name, sha }) => ({ name, sha })),
      },
    };
  }

  plan(input: MachineInput) {
    const plan = this.buildPlan(normalize(input));
    return { ...plan, applied: false, clone: "full", diskPolicy: "Copy the template disks within the selected budget" };
  }

  private async template(pve: PveMachine, input: MachineInput): Promise<GuestDisk[]> {
    const source = await pve.show(input.template);
    if (String(source.config.template) !== "1" || source.status !== "stopped") {
      machineError("The selected source must be a stopped Proxmox VM template", "machine_template");
    }
    assertCpuTopology(source);
    return readDisks(source.config, input.template, input.maxDiskGiB);
  }

  private async owned(entry: RecordEntry, pve: PveMachine) {
    const guest = await pve.show(), { input } = entry;
    const { name, description, template } = guest.config;
    if (name !== entry.name || description !== `devhub-mission:${entry.identity}` ||
      (template !== undefined && String(template) !== "0")) {
      machineError("Guest name, ownership marker or type differs from the mission record", "machine_identity");
    }
    const disks = readDisks(guest.config, input.vmid, input.maxDiskGiB, input.storage);
    if (entry.disks ? !sameDisks(entry.disks, disks) : disks.length !== entry.templateDisks.length ||
      disks.some(({ slot, bytes }, index) => slot !== entry.templateDisks[index]?.slot || bytes !== entry.templateDisks[index]?.bytes)) {
      machineError("Guest disks differ from the mission record or source template", "machine_disk_mismatch");
    }
    return { guest, disks };
  }

  private async verifyVolumes(entry: RecordEntry, pve: PveMachine, disks: GuestDisk[]): Promise<void> {
    const volumes = await pve.volumes();
    if (volumes.length !== disks.length || disks.some(({ volume }) => !volumes.some((item) => item.volume === volume))) {
      machineError("Storage volumes differ from the recorded guest disks", "machine_disk_mismatch");
    }
    if (volumes.reduce((total, volume) => total + volume.bytes, 0) > entry.input.maxDiskGiB * GiB) {
      machineError("VM storage exceeds --max-disk-gib", "machine_disk_budget");
    }
  }

  private view(entry: RecordEntry, pve: PveMachine, state: PveGuest["status"] | "absent" | "unchecked") {
    const { input, name, assignment, phase } = entry;
    return {
      input, name, assignment, phase, state,
      ...(entry.disks ? { disks: entry.disks, deleteConfirmation: confirmation(entry) } : {}),
      ...(state === "running" || state === "stopped" ? { access: {
        console: { endpoint: input.endpoint, node: input.node, vmid: input.vmid },
        guestIpCommand: pve.ipLookup(),
      } } : {}),
    };
  }

  /** One local operator can reserve a target VM ID at a time, across retries and processes. */
  async create(raw: MachineInput, apply: boolean) {
    if (apply !== true) return this.plan(raw);
    const input = normalize(raw);
    return featureLock(join(this.options.stateDir, "feature-locks"), `machine-${input.id}`, () =>
      featureLock(join(this.options.stateDir, "feature-locks"), `machine-vmid-${input.vmid}`, async () => {
        let entry = this.options.catalog.getRecord<RecordEntry>(registry, input.id);
        const pve = new PveMachine(this.options.run, input);
        if (entry && JSON.stringify(entry.input) !== JSON.stringify(input)) {
          machineError("Retry with the saved VM trial selection", "machine_record_conflict");
        }
        if (entry?.phase === "destroyed" || entry?.phase === "deleting") {
          machineError("This mission VM is in teardown or has already been deleted", "machine_record_conflict");
        }
        if (!entry) {
          const plan = this.buildPlan(input);
          const occupied = this.options.catalog.listRecords<RecordEntry>(registry).some((other) =>
            other.phase !== "destroyed" && other.input.endpoint === input.endpoint && other.input.vmid === input.vmid);
          if (occupied || await pve.locate()) machineError("The target VM ID is already in use", "machine_identity");
          assertFree(await pve.volumes());
          const templateDisks = await this.template(pve, input);
          entry = { ...plan, identity: randomUUID(), phase: "cloning", templateDisks };
          this.save(entry);
          await pve.clone(input.template, entry.name, `devhub-mission:${entry.identity}`);
        } else if (!await pve.locate()) {
          if (entry.phase !== "cloning") machineError("The recorded guest is missing", "machine_identity");
          assertFree(await pve.volumes());
          if (!sameDisks(entry.templateDisks, await this.template(pve, input))) {
            machineError("The source template disks changed after the VM trial was reserved", "machine_template");
          }
          await pve.clone(input.template, entry.name, `devhub-mission:${entry.identity}`);
        }
        let { guest, disks } = await this.owned(entry, pve);
        assertCpuTopology(guest);
        await this.verifyVolumes(entry, pve, disks);
        if (!entry.disks) {
          entry = { ...entry, phase: "provisioning", disks };
          this.save(entry);
        }
        if (!configured(guest, input)) {
          if (guest.status !== "stopped" || entry.phase !== "provisioning") {
            machineError("Resource configuration differs from the recorded mission VM", "machine_resource_mismatch");
          }
          await pve.configure(input.cores, input.memoryMiB);
          ({ guest, disks } = await this.owned(entry, pve));
          assertCpuTopology(guest);
          if (!configured(guest, input)) machineError("Proxmox did not retain the requested resources", "machine_resource_mismatch");
        }
        if (guest.status !== "running") {
          await pve.start();
          ({ guest } = await this.owned(entry, pve));
          if (guest.status !== "running") machineError("Proxmox has not reported the VM running", "machine_busy");
        }
        entry = { ...entry, phase: "ready" };
        this.save(entry);
        return { ...this.view(entry, pve, guest.status), applied: true };
      }));
  }

  async status(id: string) {
    const entry = this.entry(id), pve = new PveMachine(this.options.run, entry.input);
    if (entry.phase === "destroyed" || !await pve.locate()) return this.view(entry, pve, "absent");
    const { guest } = await this.owned(entry, pve);
    return this.view(entry, pve, guest.status);
  }

  async destroy(id: string, apply: boolean, confirm?: string) {
    const entry = this.entry(id);
    if (apply !== true) return { ...this.view(entry, new PveMachine(this.options.run, entry.input), "unchecked"), applied: false };
    if (confirm !== confirmation(entry)) {
      machineError("Deletion requires --apply and the exact deleteConfirmation from status", "machine_confirmation", 400);
    }
    const { vmid } = entry.input;
    return featureLock(join(this.options.stateDir, "feature-locks"), `machine-${id}`, () =>
      featureLock(join(this.options.stateDir, "feature-locks"), `machine-vmid-${vmid}`, async () => {
        const current = this.entry(id), pve = new PveMachine(this.options.run, current.input);
        if (confirm !== confirmation(current)) machineError("The VM trial identity changed", "machine_identity");
        if (current.phase === "destroyed") return { ...this.view(current, pve, "absent"), applied: true };
        if (!current.disks) machineError("Complete VM registration with create --apply before requesting deletion", "machine_disk_mismatch");
        if (await pve.locate()) {
          let { guest, disks } = await this.owned(current, pve);
          await pve.assertNoSnapshots();
          await this.verifyVolumes(current, pve, disks);
          if (guest.status === "running") {
            await pve.shutdown();
            ({ guest, disks } = await this.owned(current, pve));
            await pve.assertNoSnapshots();
            await this.verifyVolumes(current, pve, disks);
          }
          if (guest.status !== "stopped") machineError("The guest did not shut down cleanly", "machine_busy");
          this.save({ ...current, phase: "deleting" });
          await pve.remove();
          if (await pve.locate()) machineError("The target VM ID is still present after removal", "machine_busy");
        } else if (current.phase !== "deleting") {
          machineError("The recorded guest is missing", "machine_identity");
        }
        assertFree(await pve.volumes());
        const destroyed = { ...current, phase: "destroyed" as const };
        this.save(destroyed);
        return { ...this.view(destroyed, pve, "absent"), applied: true };
      }));
  }
}
