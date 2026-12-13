# Proxmox VM trials

Run these commands from the DevHub operator terminal. Each recorded feature mission can own one trial VM. The feature must have a mission description and prepared checkouts. DevHub keeps the pinned revision of each checkout with the VM record.

Use an existing, TLS-verified `pvecli` context. Supply the HTTPS origin for that context, a stopped QEMU template, a free cluster VM ID, and the destination storage on the same node. The pvecli credential needs visibility of the template, the target guest and the destination storage inventory, plus permission to clone, edit and manage the trial guest. Reserve VM IDs and storage for the operator running DevHub.

```bash
feature=ef-0123456789abcdef0123456789abcdef
selection=(
  --context trial --endpoint https://pve.example.test:8006 --node lab
  --template 9000 --vmid 9101 --storage disposable
  --cores 4 --memory-mib 4096 --max-disk-gib 12
)

devhub env machine plan "$feature" "${selection[@]}" --json
devhub env machine create "$feature" "${selection[@]}" --apply --json
devhub env machine status "$feature" --json
```

`plan` and `create` without `--apply` read the local mission record. The applied command checks the template and destination, then performs a full clone. It sets between 1 and 8 cores and 512 to 16,384 MiB of RAM on a single socket, then starts the verified clone. The disk budget is a ceiling between 1 and 128 GiB for the copied volumes. Select a template with the intended disk size and room for its Cloud-Init volume. The supported template uses ordinary Proxmox-owned VM disks, with optional EFI, TPM, and Cloud-Init volumes.

The status output provides the Proxmox origin, node and VM ID. Open that VM's **Console** in the Proxmox interface to log in using the provisioning supplied by your template. For network access, run the `guestIpCommand` printed by status if the guest has the QEMU agent and a reachable network. The template supplies the network and login account. Inside the VM, use the repository names and pinned SHAs listed under `assignment.repos`. Use an approved repository remote or Git bundle for each source and check out the specified SHA with `git checkout --detach SHA`. Use the recorded `assignment.mission` and `assignment.profile` when you start the work in the guest. The DevHub host keeps its original worktrees and private configuration.

If creation was interrupted, first read status and the Proxmox task log. Repeat the same create command to resume. The VM ID, clone marker and disk inventory are persisted locally. Resolve reported identity or volume conflicts in Proxmox before another attempt. The lock coordinates DevHub commands from this state directory. Keep other operators and automation from changing the trial VM and its storage during its lifecycle.

```bash
devhub env machine status "$feature" --json
devhub env machine destroy "$feature" --apply --confirm TOKEN_FROM_STATUS
```

Copy the exact `deleteConfirmation` printed for this VM. The approved command verifies its identity and recorded volumes, shuts it down gracefully when running, and removes the guest and its recorded disks. Guest snapshots, detached disks, foreign volumes and changed identity block deletion. DevHub verifies the absence of the guest and volumes before marking the record destroyed. If a disconnect occurs during deletion, repeat the same confirmed command to reconcile the outcome. The confirmation stays specific to this clone. Automatic idle cleanup and MCP have no VM management commands.
