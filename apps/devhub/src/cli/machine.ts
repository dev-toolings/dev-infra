import { DevHubError } from "@devhub/contracts";
import type { MachineInput, MissionMachines } from "../environments/machine";

export const MACHINE_HELP = `Usage:
  devhub env machine plan FEATURE_ID --context CONTEXT --endpoint HTTPS_ORIGIN --node NODE --template TEMPLATE_VMID --vmid TARGET_VMID --storage STORAGE --cores N --memory-mib N --max-disk-gib N [--json]
  devhub env machine create FEATURE_ID --context CONTEXT --endpoint HTTPS_ORIGIN --node NODE --template TEMPLATE_VMID --vmid TARGET_VMID --storage STORAGE --cores N --memory-mib N --max-disk-gib N [--apply] [--json]
  devhub env machine status FEATURE_ID [--json]
  devhub env machine destroy FEATURE_ID [--apply --confirm TOKEN] [--json]

Machine changes require --apply. Deletion also requires the deleteConfirmation from status.`;

export type MachineCommand =
  | { action: "plan"; json: boolean; input: MachineInput }
  | { action: "create"; json: boolean; input: MachineInput; apply: boolean }
  | { action: "status"; json: boolean; id: string }
  | { action: "destroy"; json: boolean; id: string; apply: boolean; confirm?: string };

function invalid(message: string): never { throw new DevHubError(message, "invalid_arguments", 400); }

export function parseMachineArgs(argv: string[]): MachineCommand {
  const [action, id, ...args] = argv;
  if (action !== "plan" && action !== "create" && action !== "status" && action !== "destroy") invalid(MACHINE_HELP);
  if (!id || !/^ef-[a-f0-9]{32}$/.test(id)) invalid("Select a feature environment ID");
  const selection = [
    "--context", "--endpoint", "--node", "--template", "--vmid", "--storage", "--cores", "--memory-mib", "--max-disk-gib",
  ];
  const valueOptions = new Set(action === "create" || action === "plan" ? selection : action === "destroy" ? ["--confirm"] : []);
  const boolOptions = new Set(["--json", ...(action === "destroy" || action === "create" ? ["--apply"] : [])]);
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (let index = 0; index < args.length; index += 1) {
    const option = args[index]!;
    if (values.has(option) || flags.has(option)) invalid("Duplicate machine option");
    if (boolOptions.has(option)) {
      flags.add(option);
    } else if (valueOptions.has(option)) {
      const value = args[++index];
      if (!value || value.startsWith("-")) invalid(`${option} requires a value`);
      values.set(option, value);
    } else {
      invalid("Unknown machine option");
    }
  }
  const json = flags.has("--json"), apply = flags.has("--apply");
  if (action === "status") return { action, json, id };
  if (action === "destroy") {
    const confirm = values.get("--confirm");
    if (confirm && !apply) invalid("Use --apply together with --confirm");
    return { action, json, id, apply, ...(confirm ? { confirm } : {}) };
  }
  function required(option: string): string {
    return values.get(option) ?? invalid(`${option} is required`);
  }
  function integer(option: string): number {
    const value = required(option);
    if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(Number(value))) invalid(`${option} requires an integer`);
    return Number(value);
  }
  const input = {
    id, context: required("--context"), endpoint: required("--endpoint"), node: required("--node"),
    template: integer("--template"), vmid: integer("--vmid"), storage: required("--storage"),
    cores: integer("--cores"), memoryMiB: integer("--memory-mib"), maxDiskGiB: integer("--max-disk-gib"),
  };
  return action === "plan" ? { action, json, input } : { action, json, input, apply };
}

export async function runMachineCommand(command: MachineCommand, machines: MissionMachines) {
  switch (command.action) {
    case "plan": return machines.plan(command.input);
    case "create": return machines.create(command.input, command.apply);
    case "status": return machines.status(command.id);
    case "destroy": return machines.destroy(command.id, command.apply, command.confirm);
  }
}
