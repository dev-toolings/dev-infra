# Feature environments on Ubuntu

Feature environments give each Git feature branch a separate Compose project, set of worktrees, services, database volume and local preview URL. Each environment uses a random loopback port, so two preview stacks can run together without publishing the app containers' source Compose ports.

## Requirements

- DevHub is installed on the Ubuntu host and its CLI can reach the local Docker Engine at `/var/run/docker.sock`.
- Docker Compose 2.30 or later is available through `docker compose`. The provider also uses `flock` (util-linux) on Linux and `/usr/bin/lockf` on macOS, where native services are refused.
- Git is available, and the user running DevHub can read the source repositories and write the selected worktree directory.
- Available disk space and memory are sufficient for the recipe resource limits and container images.

## Agent worktrees

An assignment is a project or recipe ID plus a mission ID. Use a short ticket
identifier such as `TASK-42`. A project has at most one active environment per
mission. A second request with the same inputs returns the same environment.
A different request for a live mission returns `mission_conflict`.

```bash
devhub root add /srv/checkouts
cd /srv/checkouts/shop-agent/src
devhub env plan --here --mission TASK-42 --json
devhub env attach --here --mission TASK-42 --json
devhub env handoff --here --json
devhub env handoff --project shop --mission TASK-42 --json
```

The last command assumes `shop` is the project reported by the attachment.
Git-only use can also infer a stable local project ID from the Git common
directory without a registered app. Supply `--project shop` if several
registered recipes match. Approve both the source and the actual worktree
when they have separate parents. Repeat `--repo NAME=/absolute/checkout` to
attach other repositories. Unmapped repositories get new managed worktrees.

An attached path must be a registered checkout of the declared Git source.
The initial SHA stays in `repos[].sha`. A refreshed mission also reports
`head` and `dirty`. Changing branches, moving the checkout or reusing it for
another live mission fails. DevHub leaves the caller's index and local edits
in place and makes its Compose bind mounts read-only. Use named volumes for
writable dependencies and caches. Native commands run as your Linux user and
can write files. Only grant `--allow-native` after reviewing the commands.

Use `--here` instead of an environment ID with `status`, `start`, `stop`,
`logs`, `test`, `exec`, `preview`, `resume` or `destroy`. Retire an external
checkout with `devhub env destroy --here`. Worktree removal targets only
DevHub-created paths in a mixed environment. An entirely external environment
refuses `--remove-worktrees`, including with `--force`. Stop keeps ownership,
and retirement frees the checkout for another mission.

| Profile | Behavior |
| --- | --- |
| `code` | Git only. This is the default for `attach`. No application, data service, Docker check or host shell is needed. |
| `tests` | Starts the selected Compose services and private data, runs bootstrap, checks and tests, and omits the browser gateway and native services. Use `env test ID` to run the test steps again. |
| `application` | Default for `create` and `integrate`. Starts the recipe, runs checks and publishes configured previews. Run the test phase separately. |

A non-code attachment requires a reviewed file or adopted recipe without
local file copies into the external checkout. An automatically generated
managed-project recipe prepares dependency directories and therefore needs
a fresh worktree. Run `env plan` with the same inputs to inspect Git revisions,
service selection, image pins, network exceptions and resource limits.
Compose enforces actual resource totals before starting services.

## Try revisions together

```bash
devhub env create shop --mission TASK-43 --profile code --new-branch fix/login --base origin/main
devhub env plan shop --mission combined --ref api=main --merge api=fix/login --ref web=fix/menu
devhub env integrate shop --mission combined --ref api=main --merge api=fix/login --ref web=fix/menu
```

The combination example assumes repositories named `api` and `web`. Git
refs must already exist locally. Use `--branch NAME=BRANCH` to check out
an existing, available branch or `--new-branch BRANCH` to create the requested
name in each repository. An occupied new name fails with `branch_exists`.
Repeat `--merge NAME=REF` to combine commits in order on the selected base.
The plan and run resolve refs independently. Supply exact SHAs from the plan
to freeze the inputs if branches may advance between commands.

Integration uses Git's `merge-tree` and `commit-tree` locally. It writes
unreferenced objects during preview, including synthetic merge commits with
a fixed identity and timestamp. It leaves contributor refs, index and working
files unchanged. Only committed changes are included. A conflict stops before
runtime allocation. The resulting revision and ordered inputs are visible
in the handoff. Git 2.43 (Ubuntu 24.04) or later is required. Git 2.44 and
later also refuse to fetch missing objects from a partial clone's remote.

## Adopt a registered project

```bash
devhub project discover /srv/checkouts/shop --json
devhub env adopt shop --json
devhub env adopt shop --corrections /srv/reviews/shop.json --json
devhub env adopt shop --corrections /srv/reviews/shop.json --apply
```

Review detected Compose files, workspaces, observed ports and conflicting
evidence. The preview lists `unresolved` decisions. The following example
selects a committed file, the services needed by the tests and a versioned
PostgreSQL image. Pick names and commands that exist in the application.

```json
{
  "compose": { "files": ["ops/compose.yml"], "profiles": [], "services": ["api", "worker"] },
  "routes": [{ "host": "api", "path": "/", "port": 8100, "service": "api", "healthPath": "/health" }],
  "data": { "postgres": "postgres:17-alpine" },
  "dataClients": ["api", "worker"],
  "testServices": ["api"],
  "steps": [{ "id": "suite", "phase": "test", "service": "api", "argv": ["bun", "test"] }]
}
```

Explicitly set `routes: []` in JSON if there is no HTTP service. Only
`--apply` validates the rendered Compose model and records the reviewed
recipe against the registered project and its Git commit. Corrections live
in the DevHub catalog. The checkout receives no file. An explicit recipe file
of the same name wins. An unsupported setup or missing service layout needs a
reviewed recipe before launch.

Discovery uses manifest metadata, variable names and configuration evidence.
The adoption flow does not import private `.env` values into the recipe or
`compose.vars`. It refuses private env-file paths and inline service credentials.
Do not place secrets in corrections, executable arguments, checked-in Compose
files or `compose.vars`. Use file references in an explicit recipe when other
private configuration is required.

## Portable recipes

Start with the [feature CLI installation](../README.md#install-the-feature-cli).
Use a trusted application that already runs in Compose. A good first project
has one HTTP origin, an optional API under a path, and its own PostgreSQL
service with a named volume. It can start on empty data and run offline after
images have been obtained. Each developer needs a local Git checkout with the
requested commits. The main app can stay running.

### Prepare once

Review the application's Compose files and the commands in the template
before using them. Share a [version 1 template](../data/examples/adminer.v1.json)
with repository names and placeholder absolute paths. Adapt these fields to the
existing application. Keep the template separate from the source checkout.

| Field | What to verify |
| --- | --- |
| `repositories` | One entry per checkout. A ref such as `HEAD` is resolved locally at creation. Use a commit ID for a fixed base. |
| `compose` | Use committed relative file paths and list every selected service, including dependencies. Keep PostgreSQL data in a named volume. |
| `routes` | Use container ports. Include a working application `healthPath` and use relative browser links. |
| `steps` | Include a `test` step that actually exercises the application. Test commands need `timeout` in the target image. |
| `isolation` | Set `hardened`. Keep external networks, external volumes and runtime Internet exceptions empty. |

Use synthetic data and separate credentials initialized inside each stack.
Never put credentials in the template, commands or tracked Compose files.
The portable command excludes local files, secret-file imports, interpolation
variables and custom domain suffixes. It supports named local routes and
ordered migrations. It does not import the primary database. Use a reviewed
local recipe when a project needs private files or host processes.

### Map the same template on each workstation

The following example assumes a compatible checkout at `$HOME/code/shop`
and a reviewed template in the current directory. Approve only the required
folder, once. Repeat `--repo NAME=PATH` for every repository, including any
deployment repository. Map a different path on each machine as needed.

```bash
devhub root add "$HOME/code/shop" --label shop
devhub env bind shop-demo ./shop.v1.json --repo app="$HOME/code/shop" --json
devhub env bind shop-demo ./shop.v1.json --repo app="$HOME/code/shop" --apply --json
devhub env recipes --json
```

Check the source paths, refs, resolved commits, services, routes and test IDs
in the preview. It creates no recipe, worktree or container. Apply repeats the
checks and creates a private file under `$DEVHUB_RECIPE_DIR` or the DevHub
state directory's `recipes/` folder. Choose a new ID if one already exists.
The checkout is unchanged. The full Compose model is validated on creation
before any containers start. A preview alone cannot establish runtime readiness.

### Run, check and recover

Use a fresh request key per branch. Keep each key for retries of that exact
request. Run these commands in Bash with jq. Change the refs to commits
available in your checkout.

```bash
set -euo pipefail
run_id="$(date +%s)-$$"
alpha="$(devhub env create shop-demo --feature alpha --base HEAD --idempotency-key "$run_id-a" --json | jq -er .data.id)"
beta="$(devhub env create shop-demo --feature beta --base HEAD --idempotency-key "$run_id-b" --json | jq -er .data.id)"
for id in "$alpha" "$beta"; do
  devhub env status "$id" --json | jq '.data | {observed, repos, preview}'
  devhub env test "$id" --json
done
devhub env stop "$alpha"
devhub env start "$alpha"
devhub env preview "$alpha" --json
```

Use the returned worktree paths for edits. Confirm that each URL serves the
expected branch and each database sees only its own test rows. Check the
original app too. If the terminal disconnects, repeat the same create command
with the **original key**. A replay returns the same ID. For an interrupted
operation, inspect `devhub env logs ID --service operation` and resume with
`devhub env start ID`. A failed operation may still have allocated resources.
Use `devhub env list --json` to locate the ID. A changed request needs a new key.

When finished, `devhub env stop ID` keeps a restartable environment.
`devhub env destroy ID` retires it and keeps worktrees, branches and volumes.
Check the retained inventory. If no scheduler runs, stop manually. See
[lifecycle and idle stop](#start-stop-and-remove).

### Reproduce the Adminer handoff

The [reference Compose app](../data/examples/adminer/compose.yml) runs
Adminer and PostgreSQL from pinned images. A private login is generated in
each project's own volume. The single writable marker file lets the hardened
app run as the owner of the Git worktree. Files created with mode 0600 may be
unreadable to an image's default user on a read-only mount.

On an authorized local Docker host, from the extracted candidate, cache
the application images once if needed, then run the check:

```bash
docker compose --env-file /dev/null -f data/examples/adminer/compose.yml pull
DEVHUB_TEST_CLI="$HOME/.local/bin/devhub" python3 tests/feature-handoff.py
```

The check requires Python 3, the reference images cached locally and enough
Docker bridge subnets for the primary and both branches. It runs the original
app, interrupts an allocation, replays the same request, checks both HTTP
markers and app-to-database connections, verifies SQL isolation and a restart,
and proves dirty-file protection and normal retention. It purges **only its
own disposable volumes** at exit. Failed runs keep their temporary directory
for diagnosis. Two independent homes and checkout paths on one host exercise
portability. A second physical workstation and browser acceptance are separate
checks. A first run can also download the pinned Caddy image. Record cold
installation time separately from the warm branch timings. The primary
measurement covers one ordinary Compose start, not a manual two-branch setup.

## Existing integration fixtures

Run the fixture on a development Docker host. It creates and removes local containers, networks, volumes, worktrees and fixture images.

## Run the integration fixture

The runner creates three temporary Git repositories from `data/examples/feature-environment/`: frontend, API and deployment. It writes the checked-in version 1 recipe after replacing its three repository path tokens. It uses private temporary XDG directories and a separate worktree root. It concurrently creates two environments, moves the source branch and verifies the checkouts stay pinned to their recorded commits, starts the Docker services, checks same-origin HTTP and WebSocket routing, writes and reads separate SQL rows, checks data after a stop and restart, verifies dirty worktree retention and destroy refusal, then destroys the environments and removes the fixture images.

```bash
python3 tests/feature-environments.py
python3 tests/feature-recovery.py
python3 tests/feature-project.py
python3 tests/feature-hmr.py
```

`feature-hmr.py` starts a real Vite dev server in a `hardened` feature that keeps Internet access for it alone, then checks that a CSS change in the worktree reaches the browser socket through the preview as a hot update. Vite 6 and later accept the HMR socket only with the token of its client script, which a browser loaded from the preview has.

Pass `--five` to create five feature environments concurrently. Use `devhub env timer-install` to enable periodic reconciliation separately.

The two-feature run starts a disposable primary app against the source checkout and checks its response after removing a feature. Both runs check that the existing `dev-infra` containers remain running. It checks fixture image IDs before removing the fixture-specific tags. It never removes images from other projects.

## A feature of a DevHub project

A project DevHub runs in Docker (created with `devhub new` or `devhub import`) needs no recipe file: `devhub env create PROJECT --feature NAME` derives one. A recipe file with the same name wins.

- The feature gets a worktree of the project, started from its current `HEAD` unless `--base` says otherwise. A new project needs a first commit.
- A mission or an explicit application profile uses private data services with empty volumes. The generated recipe selects the managed service versions and grants only the app Internet access to install dependencies. Use a reviewed recipe to define migrations or tests. MySQL and MariaDB need an explicit recipe.
- A legacy request without a mission or profile, or an operator explicitly using `--copy-database` on a managed app, uses the original project network. It can reach shared services. PostgreSQL data is copied into a separate database and role named after the feature (`dh_ef_...`). Ordinary retirement retains that database. `destroy --purge-data` drops the copy.
- `REDIS_PREFIX`, `MEILISEARCH_INDEX_PREFIX` and the app URL point to the feature. The app URL becomes `http://<feature>-<id>.<project>.localhost`, which answers once the proxy runs (`devhub up --with proxy`); the loopback `preview.url` works without it.
- Each service gets 2 CPUs and 2,048 MiB, and stops after 24 hours without activity. Readiness waits for the start period of the app health check plus 30 seconds (330 seconds for a project from `devhub new`), so a first dependency install can finish. Database commands always target the local Docker Engine at `/var/run/docker.sock`, like the feature containers.

`python3 tests/feature-project.py` checks this on real Docker: it needs `infra-postgres` running and creates, then removes, a throwaway project.

## Install the recipe manually

Copy the three example repositories into a directory outside DevHub's own checkout, initialize each as a Git repository and commit the fixture.

```bash
mkdir -p "$HOME/src/feature-fixture"
cp -R data/examples/feature-environment/frontend data/examples/feature-environment/api data/examples/feature-environment/deployment "$HOME/src/feature-fixture/"
for repo in frontend api deployment; do
  git -C "$HOME/src/feature-fixture/$repo" init --initial-branch=main
  git -C "$HOME/src/feature-fixture/$repo" add .
  git -C "$HOME/src/feature-fixture/$repo" -c user.email=fixture@example.invalid -c user.name=fixture commit -m fixture
done
```

Add the parent directory to DevHub's approved roots. The recipe uses absolute source paths. Copy the versioned template to the recipe directory and replace its path tokens with the clone paths.

```bash
devhub root add "$HOME/src/feature-fixture" --label feature-fixture --json
export DEVHUB_RECIPE_DIR="$HOME/.config/devhub/recipes"
mkdir -p -m 700 "$DEVHUB_RECIPE_DIR"
cp data/examples/feature-environment/recipe.v1.json "$DEVHUB_RECIPE_DIR/fixture.json"
python3 - "$DEVHUB_RECIPE_DIR/fixture.json" "$HOME/src/feature-fixture" <<'PY'
import sys
from pathlib import Path

recipe = Path(sys.argv[1])
root = Path(sys.argv[2]).resolve()
text = recipe.read_text()
for name in ("frontend", "api", "deployment"):
    text = text.replace(f"/ABSOLUTE/PATH/TO/{name}", str(root / name))
recipe.write_text(text)
recipe.chmod(0o600)
PY
```

Choose a worktree directory outside the source repositories and the DevHub state directory. Use the same path across CLI runs.

```bash
export DEVHUB_WORKTREE_ROOT="$HOME/devhub-feature-worktrees"
mkdir -p -m 700 "$DEVHUB_WORKTREE_ROOT"
```

Create and start the feature environment.

```bash
devhub env create fixture --feature websocket-demo --idempotency-key websocket-demo-1 --json
devhub env status <environment-id> --json
```

The versioned JSON response is shaped as `{"version":1,"data":...}`. The environment's `preview` contains `url`, `port`, and `tunnel` (`remoteHost` and `remotePort`). Use the returned URL to open the page and check `/api/health`. The page's browser script opens `/api/ws` against that same origin.

## Recipe format

The complete example is [recipe.v1.json](../data/examples/feature-environment/recipe.v1.json). Recipe JSON is validated before use. Repository `path` values and secret-file paths are absolute. Compose file paths and local-file targets are repository-relative. A step's `argv` is an argument array executed directly, without a shell. Keep each argument as a JSON string and escape embedded quotes as `\"`. To use shell syntax, explicitly pass a shell and its arguments.

Version 1 includes `repositories`, `compose`, `routes`, `steps`, `shared`, `resources`, and `idleMinutes`. `localFiles`, `isolation`, `capabilities` and `internet` are optional. `databaseUrlQuery` (for example `"serverVersion=16&charset=utf8"`, which Doctrine needs) is appended to the private PostgreSQL `DATABASE_URL` and `DB_URL`; libpq clients such as `psql` reject such parameters in a URL. `compose.services` names the selected services. Route paths map to a selected service and container port. Use `healthPath` to name a dedicated health endpoint. Steps use `install`, `migrate`, `seed`, `check`, or `test` phases. `retry` defaults to safe for ordinary steps and manual for seed steps. External networks and volumes must be listed in `shared` before a Compose file can use them.

`isolation` picks how far a feature is separated from the host and the other stacks:

| Level | What the provider enforces |
| --- | --- |
| `shared` (default) | Feature-owned containers, networks and volumes. External networks and volumes listed in `shared` are allowed. |
| `dedicated` | No shared networks or external volumes. Outbound access requires an explicit service exception. |
| `hardened` | `dedicated`, plus every service drops all capabilities except those listed for it in `capabilities` (Docker default set only), runs with `no-new-privileges`, runs as the host user when it mounts a worktree, read-only or writable (any other user there is refused), and sits on internal networks without Internet access. Services listed in `internet` keep a route out. The preview gateway alone joins a network that publishes its loopback port. |

`hardened` limits mistakes in trusted code. It shares the host kernel and is no boundary for hostile code. Images that need root at startup, such as the official PostgreSQL image, need their capabilities listed, for example `"capabilities": {"postgres": ["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETGID", "SETUID"]}`. Files baked into an image as root with mode 0600 cannot be read by the host user: mount the worktree code instead.

The deployment Compose fixture deliberately declares a fixed host port and a fixed database volume name. The database recipe waits for the permanent TCP listener, migrates a table and seeds one row safely. DevHub removes published app ports, adds its loopback preview gateway, and assigns the managed volume a name scoped to each feature. The PostgreSQL volume keeps each environment's data separate. Caddy uses a feature-owned network common to the routed services when available. It uses a dedicated feature ingress network when those services are on separate networks.

### Resource and startup controls

The [parallel mission template](../data/examples/agent-mission.v1.json)
has two browser origins, an API, a worker, a bootstrap runner and five private
services. [Exercise it on an authorized host](mission-acceptance.md).

- `data` maps supported service names to versioned images. Keys are also
  Docker DNS names. Do not define another service of the same name in Compose.
  PostgreSQL, Redis, RabbitMQ, Meilisearch and Mailpit receive separate named
  volumes and an internal network. `dataClients` limits the services that
  receive connection settings. Omitting it selects all application services.
  Generated credentials are private files per environment. They survive
  stop and restart and are removed on retirement. Use stop to keep the runtime
  resumable. Retained volumes alone do not retain their access configuration.
- `bootstrapServices` lists the services required before installation,
  migrations and seed operations. Private data services join that list
  automatically. Configure a long-running runner there for any bootstrap
  command that should precede the app. After those steps, DevHub starts the
  remaining services. A recipe without either field keeps the original startup
  order. `testServices` must include all step services and their dependencies.
  Without it the test profile selects services referenced by steps and bootstrap.
- A route's optional `host` is a short lowercase label. For `api` the local
  name looks like `api-login-1a2b3c4d.localhost`. Start the proxy profile for
  named hosts. Distinct host labels can serve the same path. Use
  `"origins": {"web": {"API_ORIGIN": "api"}}` to pass the generated browser
  origin into the web service. Add a path after the label when the service
  needs a full URL: `"MERCURE_PUBLIC_URL": "mercure/.well-known/mercure"` gives
  `http://mercure-login-1a2b3c4d.localhost/.well-known/mercure`. A path uses
  letters, digits and `. _ ~ % -` between slashes, without `.` or `..`
  segments. Inside Compose, use service DNS for internal calls. See [native callbacks](native-missions.md) for a host process.
- `resources.cpus` and `memoryMiB` supply missing per-service limits.
  Explicit Compose caps are retained. The lower limit wins if a model supplies
  two. `resources.pids` defaults to 512. The optional
  `resources.budget` has `cpus` and `memoryMiB` for the whole environment,
  including data, native services and the gateway. Exceeding a total returns
  `capacity_cpu` or `capacity_memory` before startup.
- A dedicated or hardened stack uses internal Docker networks. Only services in
  `internet` gain an additional route out. Dedicated recipes can explicitly
  allow named callers in `hostAccess`. The renderer rejects unapproved host
  aliases and reports variables pointing at shared infrastructure by name.
  These controls are for trusted code. They do not prove packet-level isolation
  from the host or other processes sharing its kernel.

## Start, stop and remove

- `devhub env stop ID` stops containers and keeps the worktrees and database volume. Start the same ID again to reuse them.
- `devhub env start ID --build` rebuilds the feature images and starts the environment. A normal `start` reuses available images.
- `devhub env test ID` runs recipe steps in the `test` phase.
- `devhub env destroy ID` removes the owned containers, private networks and preview registrations. The environment record keeps the inventory of retained worktrees, branches, named volumes and built image references. Start a new environment for further development.
- Add `--remove-worktrees` to remove the feature worktrees with Git. Tracked changes, untracked and ignored files, and declared local files block removal. `--force` with this flag authorizes discarding those files. Branches and commits are kept.
- Add `--purge-data` independently to remove the feature's verified named volumes. Use named volumes for persistent application data. Writable binds inside a worktree share that worktree's removal lifecycle.
- `devhub env list`, `status ID`, `doctor`, and `reconcile` show local environment and recovery state.

Run `devhub env timer-install` to write, enable and start the systemd user timer. It runs `env reconcile` once per minute and inherits the paths and limits configured in the installation command. Check it with `systemctl --user status devhub-feature-reconcile.timer` and read its run output with `journalctl --user -u devhub-feature-reconcile.service`. Keep the user manager running between SSH logins with `loginctl enable-linger "$USER"` if your administrator permits it. Run `systemctl --user disable --now devhub-feature-reconcile.timer` to stop periodic reconciliation.

Idle eligibility defaults to 24 hours after the last lifecycle operation, `exec` or `test`. Set `idleMinutes` to override it. Opening a page, polling status, reading logs or typing in a checkout does not renew activity. `idle.eligibleAt` marks eligibility. The server checks every 15 minutes while running. The CLI status checks the optional one-minute timer separately. An inactive or unknown timer cannot guarantee a stop time. The timer skips environments with active operations. Idle stop retains worktrees, branches and database data. If a stop or its preview route update fails, reconciliation inspects the current resources and retries the stop. The provider supports live stop/start. Pause, snapshots, strict disk quotas and remote Docker contexts are unsupported.

The defaults are five active environments, two concurrent build or bootstrap operations, and 2,048 MiB free on each relevant filesystem. Override them in the DevHub process with `DEVHUB_FEATURE_MAX_ACTIVE`, `DEVHUB_FEATURE_MAX_BUILDS` and `DEVHUB_FEATURE_MIN_FREE_MIB`. Use the same settings for the CLI, controller and timer. Git-only missions consume no active Docker slots. Docker logs rotate at 10 MB per file and three files per container. DevHub also keeps a bounded operation log.

## Preview and DNS troubleshooting

The direct preview listens on `127.0.0.1` at the port reported in `preview`. It is local to the Ubuntu host. For a remote workstation, forward that loopback endpoint over SSH from the workstation, using the host's reported port as the remote port.

```bash
ssh -N -L 127.0.0.1:<local-port>:127.0.0.1:<preview-port> <ubuntu-host>
```

Open `http://127.0.0.1:<local-port>` on the workstation. Keep the published host binding on loopback. Docker can allocate a different remote port after a stop and start. The panel displays the preview links for ready environments using the latest reported address. Read `devhub env preview ID --json` before reopening the tunnel. A configured domain alias keeps the same name as the upstream port changes.

Check these points if the preview fails.

1. Check `devhub env status ID --json` for `observed`, `operation`, and `preview`.
2. Check `devhub env logs ID devhub-preview --tail 100` and the application service logs.
3. From the Ubuntu host, request the returned preview URL and `/__devhub_health`, then request `/api/health`.
4. For an SSH tunnel, confirm its remote endpoint is `127.0.0.1:<preview.tunnel.remotePort>` on the Ubuntu host.

An optional `previewDomain` puts aliases of the form `feature-ID.<domain>` in the existing Caddy proxy. Start it explicitly on Ubuntu with `devhub up --with proxy`. If its HTTP port differs from 80, provide the matching `DEVHUB_FEATURE_PROXY_PORT` to the CLI, controller and timer. The proxy binds to Ubuntu loopback.

For a private DNS and TLS setup, point a wildcard record at your VPN or development ingress address and configure that ingress to forward the original Host header and WebSocket upgrades to the Ubuntu Caddy loopback listener. This requires a listener that can reach Ubuntu loopback, typically a TLS gateway on the same host listening on the private interface. Verify hostname resolution and TLS from the workstation. For a domain alias through SSH alone, forward the Caddy port, resolve the generated host to `127.0.0.1` on the workstation and include the workstation's forwarded port in the URL.

Keep application browser requests relative, including the base URL and WebSocket path. Configure trusted hosts and proxies, origin checks, host-only cookies, and any redirect or callback URLs for the feature origin. For external email, payments and webhooks, declare development substitutes or test credentials in the recipe. Caddy forwards requests and upgrades. Access control comes from the SSH or private ingress configuration.

## Escape command and API contract

Run the CLI on the Ubuntu Docker host, either directly or over SSH. Machine clients use the `--json` flag before the `--` delimiter for application arguments.

| Intent | CLI |
| --- | --- |
| Resolve inputs without launching | `devhub env plan PROJECT --mission TICKET --profile tests --json` |
| Adopt an existing application | `devhub env adopt PROJECT [--corrections FILE] [--apply] --json` |
| Attach and locate work | `devhub env attach --here --mission TICKET --json`, `devhub env handoff --here --json` |
| Combine commits | `devhub env integrate PROJECT --mission TICKET --merge NAME=REF --json` |
| Recover a failed launch or teardown | `devhub env resume ID [--retry-step STEP] --json` |
| Plan a disposable guest | `devhub env machine --help` and the [pvecli guide](mission-vm.md) |
| Bind an existing project (CLI only) | `devhub env bind ID TEMPLATE --repo NAME=PATH... [--apply] --json` |
| Discover recipes and environment IDs | `devhub env recipes --json`, `devhub env list --json` |
| Create and start | `devhub env create PROJECT --feature NAME --idempotency-key KEY --json` |
| Read current readiness and inventory | `devhub env status ID --json` |
| Launch or rebuild | `devhub env start ID [--build] [--retry-step STEP] --json` |
| Stop and retain resources | `devhub env stop ID --json` |
| Resolve the tunnel endpoint | `devhub env preview ID --json` |
| Inspect application or operation logs | `devhub env logs ID --service api --tail 100 --json`, or use `--service operation` |
| Run a command in a service | `devhub env exec ID --service api --timeout 60 --json -- COMMAND ARG` |
| Run the recipe tests | `devhub env test ID --json` |
| Remove runtime resources or purge | `devhub env destroy ID [--purge-data] [--remove-worktrees] [--force] --json` |
| Check the local provider and reconcile | `devhub env doctor --json`, `devhub env reconcile --json` |

Use `--base REF` for the default across repositories. `--ref NAME=REF` overrides one repository. `--branch NAME=BRANCH` explicitly attaches a local branch if Git can check it out in another worktree. Ref resolution uses local Git objects. Fetch updates in the source repository first when needed.

A successful response uses `{"version":1,"data":...}`. A rejected request uses `{"version":1,"error":{"code":"...","message":"..."}}`. If create or another lifecycle action acquires an environment and then fails, the response still carries its stable `data.id` and `data.operation.error` on stdout, with a nonzero process exit. Application command results include `code`, `stdout` and `stderr`. Top-level usage errors exit 2. Reuse the same create key for retransmission. A change to the project, feature, refs, attached branches or build request with that key returns `idempotency_conflict`.

Create and start wait for initial checks. While a command is running, a separate `list` or `status` request can report its ID and `operation.step`. `desired` represents the requested lifecycle state. `observed`, `resources.containers[].health`, `observationError`, and `operation.state` report the latest observation and operation. After an interruption, run reconcile and inspect status. Bootstrap install, migrate and seed steps keep their completion state. A manual step whose side effects are uncertain requires checking its effects before `start --retry-step STEP`.

A create retry with the same key returns the existing environment. If its allocation or launch was interrupted, the result reports `operation.state` as `interrupted`. Inspect the environment and run `devhub env resume ID`. The operator CLI can also
resume a failed removal with its original purge and worktree options. Check the
operation and its approval first. A scoped MCP session can retry startup, while
purge, force and resuming a deletion remain outside its tools.

The paired loopback controller uses `/api/v1/environments`. GET lists, POST creates, and GET or DELETE on `/:id` reads or removes. POST to `/:id/start`, `stop`, `exec`, `test` and `preview` uses JSON bodies. GET `/:id/logs?service=api&tail=100` reads logs. Create accepts optional `mission`, `profile` and `newBranch` fields and the idempotency
key in the request body or `Idempotency-Key` header. The panel omits unused options.
An older server may omit idle state and named URLs. Treat missing status as unknown.
Host paths, native approval, managed database copying and guest management are CLI options. Use the existing DevHub session and Origin controls. Host-level timer installation stays on the CLI.

## Bootstrap and Git troubleshooting

- If Git rejects an attached branch, run `git worktree list` in its source repository. Choose a free branch explicitly or let DevHub allocate one. The initial commit and branch are recorded per repository.
- If Compose rejects a bind, build or environment path, use a checked-in worktree path or a recipe-approved file. Other repositories are available through `DEVHUB_REPO_<NAME>` interpolation, where the name is uppercase with underscores. Relative paths resolve from the recipe's Compose project directory.
- A recipe's `compose.vars` populate interpolation. Service environment values belong in the Compose service definition or its approved `env_file`. A `compose.secretFiles` value points at a specific host file and supplies its path for a Compose secret reference. Keep literal secrets out of committed recipes. The generated Compose snapshot records file references for `env_file` and Compose secrets. Docker reads the values from those files when it starts the services.
- If the provider rejects fixed networking, a host namespace, privileged access or an unapproved external resource, use a bridge network and named local volumes. Only the Caddy gateway publishes a host port. DevHub rejects anonymous image volumes unless their mount targets are declared explicitly.
- If a bootstrap step fails, inspect `devhub env logs ID --service operation`. Use an image with a compatible `timeout` executable for targeted commands. Run checks against their dedicated service, and make repeatable migrations safe to rerun.

Use the fixture credentials only for this disposable example.
