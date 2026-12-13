import { expect, test } from "bun:test";
import { parseMachineArgs } from "./machine";

const id = "ef-0123456789abcdef0123456789abcdef";
const selection = [
  "--context", "trial", "--endpoint", "https://pve.example.test:8006", "--node", "lab",
  "--template", "9000", "--vmid", "9101", "--storage", "disposable",
  "--cores", "4", "--memory-mib", "4096", "--max-disk-gib", "12",
];

test("parses the explicit VM selection and defaults create to preview", () => {
  expect(parseMachineArgs(["plan", id, ...selection, "--json"])).toEqual({
    action: "plan", json: true, input: {
      id, context: "trial", endpoint: "https://pve.example.test:8006", node: "lab", template: 9000,
      vmid: 9101, storage: "disposable", cores: 4, memoryMiB: 4096, maxDiskGiB: 12,
    },
  });
  expect(parseMachineArgs(["create", id, ...selection])).toMatchObject({ action: "create", apply: false });
  expect(parseMachineArgs(["create", id, ...selection, "--apply"])).toMatchObject({ action: "create", apply: true });
  expect(() => parseMachineArgs(["plan", id, ...selection, "--apply"])).toThrow("Unknown machine option");
  expect(() => parseMachineArgs(["create", id, ...selection, "--vmid", "9102"])).toThrow("Duplicate machine option");
  expect(() => parseMachineArgs(["create", id, ...selection.slice(0, -1), "1e2"])).toThrow("requires an integer");
});

test("requires explicit mutation flags and rejects options owned by pvecli", () => {
  const token = "delete-disks/lab/9101/01899c3f-7c55-438f-adf9-17c59a3d08e8";
  expect(parseMachineArgs(["status", id, "--json"])).toEqual({ action: "status", json: true, id });
  expect(parseMachineArgs(["destroy", id])).toEqual({ action: "destroy", json: false, id, apply: false });
  expect(parseMachineArgs(["destroy", id, "--apply", "--confirm", token])).toEqual({
    action: "destroy", json: false, id, apply: true, confirm: token,
  });
  expect(() => parseMachineArgs(["destroy", id, "--confirm", token])).toThrow("Use --apply together with --confirm");
  expect(() => parseMachineArgs(["destroy", id, "--apply", "--confirm", "--force"])).toThrow("--confirm requires a value");
  for (const flag of ["--yes", "--force", "--purge", "--destroy-unreferenced-disks"]) {
    expect(() => parseMachineArgs(["destroy", id, "--apply", flag])).toThrow("Unknown machine option");
  }
});
