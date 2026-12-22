# <img src="apps/web/public/favicon.svg" width="32" height="32" alt=""> DevHub

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Docker Compose](https://img.shields.io/badge/Docker-Compose-2496ED?logo=docker&logoColor=white)
![Bash](https://img.shields.io/badge/Shell-Bash-4EAA25?logo=gnubash&logoColor=white)
[![CI](https://github.com/dev-toolings/dev-infra/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/dev-toolings/dev-infra/actions/workflows/ci.yml)

**Run two branches alongside your local app, each with a separate preview and data.
Share everyday Docker services across your other projects.**

> [!IMPORTANT]
> The published `v0.0.3` CLI lacks `devhub env`. For parallel branches, use the
> [verified source candidate](#install-the-feature-cli) and run `make check-install`.
> The version string alone cannot identify this unreleased candidate.

DevHub is a Docker Compose development stack controlled by a single Bash CLI.
Instead of defining database, cache, mail, search, and queue services in every
project, you start them once with `devhub up` and connect any application through
a shared Docker network.

DevHub also includes a local project manager (Bun required): approved workspace
roots, in-place project registration with presets, dependency-aware start/stop,
status and merged logs, an authenticated loopback API and a React control panel,
plus image scanning and verified image-reference remediation. See
[docs/devhub.md](docs/devhub.md) for the full workflow.

`devhub new node shop --root ~/code --apply`, or the panel page `/projects/new`, creates
a project in Docker or native mode and starts it. See
[docs/devhub.md](docs/devhub.md#create-a-project).

`devhub import PATH --apply` runs a Hono project with no Compose file in an isolated
dev container, with its own database, network and port. See
[docs/devhub.md](docs/devhub.md#import-a-hono-project).

Already working in a Git worktree? Approve its parent with `devhub root add PATH`.
From the checkout, run `devhub env attach --here --mission TASK-42`. It keeps
your edits and starts no services. `devhub env handoff --here` reports the
checkout, its revision, the last check and any active preview URLs.
[Agent missions](docs/agent-missions.md) explains how to reconnect an agent
with `devhub mcp --project PROJECT --mission TASK-42`.

`devhub env bind ID TEMPLATE --repo NAME=PATH` previews a portable recipe for
approved local checkouts. Add `--apply` to save it outside the project.
`devhub env create PROJECT --feature NAME` starts a feature environment from a
versioned recipe. Use `--profile code`, `tests` or `application` to select the runtime.
Reuse the same idempotency key to recover the environment ID and state after
an interrupted create. The CLI, loopback API and panel expose lifecycle actions. See the
[Ubuntu setup, preview and Escape API guide](docs/feature-environments.md).

The project manager keeps existing repositories where they are. You approve
workspace folders, register a project and describe its components. A project can
combine a Docker backend with a native frontend, or use an existing Compose
stack. The CLI and the optional React control panel use the same project
catalog and lifecycle engine.

Projects keep their own Dockerfiles, Compose configuration, application checks
and data. Shared DevHub services remain a separate infrastructure stack.
Registering a project does not move it, change its Compose identity or adopt
unmatched containers. Unregistering removes catalog metadata only.

Project-manager dependencies are installed with Bun using the committed lockfile.
The manager runs on Linux and macOS. Native process management needs Linux user
systemd services: on macOS, projects run in Docker. The controller
uses a loopback listener and a one-time local pairing code; project execution
runs trusted local code and does not provide a hostile-code sandbox. Image
maintenance is a separate, explicit workflow with a source preview, candidate
validation and activation of the exact validated image. A scan alone does not
prove that a vulnerability has been corrected.

## Table of Contents

- [Why DevHub](#why-devhub)
- [Services](#services)
- [Profiles](#profiles)
- [Requirements](#requirements)
- [Installation](#installation)
- [Install the feature CLI](#install-the-feature-cli)
- [Update and uninstall](#update-and-uninstall)
- [Quick Start](#quick-start)
- [CLI Reference](#cli-reference)
- [Database Management](#database-management)
- [Connecting External Projects](#connecting-external-projects)
- [Configuration](#configuration)
- [Troubleshooting](#troubleshooting)
- [Releasing](#releasing)
- [Security](#security)
- [License](#license)

Built for teams and solo developers working on multiple web applications, APIs,
or background workers that need common local infrastructure without per-project
duplication.

## Why DevHub

- **Start once, use everywhere**: share databases, cache, search, mail and queues.
- **Stable addresses**: fixed `infra-*` container names and configurable host ports.
- **Two profiles**: `core` and `async`, both started by `devhub up`.
- **Persistent data**: named volumes survive container replacement.

## Services

| Service | Container | Port(s) | UI | Profile |
|---|---|---|---|---|
| PostgreSQL 17 with pgvector | `infra-postgres` | `5432` | - | core |
| MySQL 8 | `infra-mysql` | `3306` | - | core |
| MariaDB 12 | `infra-mariadb` | `3307` | - | core |
| Redis 7 | `infra-redis` | `6379` | - | core |
| Meilisearch | `infra-meilisearch` | `7700` | [localhost:7700](http://localhost:7700) | core |
| Mailpit | `infra-mailpit` | `1025` / `8025` | [localhost:8025](http://localhost:8025) | core |
| Adminer | `infra-adminer` | `9080` | [localhost:9080](http://localhost:9080) | core |
| Dozzle | `infra-dozzle` | `8888` | [localhost:8888](http://localhost:8888) | core |
| RabbitMQ 4 | `infra-rabbitmq` | `5672` / `15672` | [localhost:15672](http://localhost:15672) | async |
| Caddy 2 | `infra-caddy` | `80` (host network, loopback only) | `http://<project>.localhost` | proxy |

The [shared PostgreSQL image](data/postgres/Dockerfile) builds pgvector against the same
Alpine server version. Run `docker compose --profile core build postgres` when updating
the image. Replacing the container keeps its existing PostgreSQL 17 volume and briefly
disconnects clients. An administrator enables `CREATE EXTENSION IF NOT EXISTS vector`
only in databases that need it.

Projects requesting another version share a separate instance such as `infra-postgres-16`,
with its own volume and a free loopback port. Existing registrations for
`infra-postgres-17` keep their original instance. New PostgreSQL 17 projects use
`infra-postgres`. `devhub up`, `down` and `ps` include these instances.

## Profiles

| Profile | Services | Default |
|---|---|---|
| `core` | PostgreSQL, MySQL, MariaDB, Redis, Meilisearch, Mailpit, Adminer, Dozzle | Yes |
| `async` | RabbitMQ | Yes |
| `proxy` | Caddy (`http://<project>.localhost`) | No |

```bash
devhub up                  # core + async (RabbitMQ)
```

## Requirements

- Docker Engine 24+ with Compose v2
- Bash (the 3.2 of macOS is enough)
- `jq` (for `devhub open` and `devhub doctor`)
- Optional: `make`, `xdg-open` (Linux) or `open` (macOS)

## Installation

### Install the feature CLI

Use Ubuntu or macOS, Git, Bun (tested with 1.4.4), Make, jq, a local Docker Engine
reachable at `/var/run/docker.sock` and Compose 2.30 or later. Ubuntu also needs flock;
macOS ships its own lock tool. Native services and the idle timer need Linux. Verify the SHA-256 against the digest supplied
with the candidate. Extract into a fresh directory. Keep it in place because
the installed executable links back to it.

```bash
sha256sum -c devhub-local.tar.gz.sha256
mkdir devhub-local
tar -xzf devhub-local.tar.gz -C devhub-local --strip-components=1
cd devhub-local
make install
export PATH="$HOME/.local/bin:$PATH"
make check-install
devhub env bind --help
devhub env attach --help
devhub mcp --help
```

From a checkout containing this feature, start at `make install`. The check
reads the installed CLI's capabilities and reports the optional idle timer
separately. An inactive timer does not prevent use. This path does not start
the shared stack. Follow the [two-branch handoff](docs/feature-environments.md#portable-recipes)
to configure an existing app and verify its data.

### Shared services from a published release

**One-liner** (installs the latest release to `~/.local/share/devhub`, no sudo):

```bash
curl -fsSL https://raw.githubusercontent.com/dev-toolings/dev-infra/main/install-remote.sh | bash
```

Pin a specific version, or track the bleeding-edge `main` branch:

```bash
# exact release
curl -fsSL https://raw.githubusercontent.com/dev-toolings/dev-infra/main/install-remote.sh | DEVHUB_VERSION=v0.0.1 bash

# always-latest development branch (unpinned, not reproducible)
curl -fsSL https://raw.githubusercontent.com/dev-toolings/dev-infra/main/install-remote.sh | DEVHUB_VERSION=main bash
```

`DEVHUB_VERSION` defaults to `latest` (newest published GitHub Release). If no
release exists yet, the installer falls back to `main` with a warning.

Custom install path:

```bash
curl -fsSL https://raw.githubusercontent.com/dev-toolings/dev-infra/main/install-remote.sh | DEVHUB_DIR=~/tools/devhub bash
```

**Manual** (if you prefer git clone):

```bash
git clone git@github.com:dev-toolings/dev-infra.git dev-infra
cd dev-infra
make install
```

Both methods symlink the CLI to `~/.local/bin/devhub` and add zsh shortcuts
(`dh`, `dhup`, `dhps`, `dhdown`) via `~/.config/devhub/devhub.zsh`.

To skip shell integration, run the CLI directly:

```bash
./bin/devhub help
```

### Update and uninstall

Verify the next candidate, extract it to a new directory and repeat installation
and checks there. Keep the previous shared stack's local configuration in its
original location. Use `make uninstall` from the active checkout to remove the
CLI link and unmodified shortcut file. The optional source line in `~/.zshrc`
can be removed manually. Running applications, user state, worktrees and volumes
stay in place. Stop features you no longer want running before uninstalling.

## Quick Start

```bash
devhub up               # start core + async services
devhub ps               # show container status
devhub doctor           # health, network, and port diagnostics
devhub open adminer     # open Adminer in browser
devhub db create myapp  # create a PostgreSQL database + role
```

## CLI Reference

| Command | Description |
|---|---|
| `devhub up [--with profile,...]` | Start shared services (default: `core,async`) |
| `devhub down` | Stop and remove all shared containers |
| `devhub restart [--with profile,...]` | Restart services |
| `devhub ps` | Show service status |
| `devhub logs [service]` | Follow logs |
| `devhub open <target>` | Open a service UI (`mailpit`, `adminer`, `dozzle`, `rabbitmq`, `meili`) |
| `devhub db create <db> [user] [pass]` | Create PostgreSQL database and role |
| `devhub db import [args]` | Run custom import script (`data/scripts/import-db.sh` or `DEVHUB_IMPORT_SCRIPT`) |
| `devhub db list` | List PostgreSQL databases |
| `devhub doctor` | Diagnostics: health, network, ports |
| `devhub help` | Show help |
| `devhub version` | Show the installed DevHub version |
| `devhub setup [--install-deps]` | Check the project manager prerequisites |
| `devhub presets` | List supported project presets |
| `devhub versions` | Check pinned versions for end of life and CVEs (needs Go) |
| `devhub root add\|list\|remove` | Approve workspace folders for the project manager |
| `devhub new <stack> <name> --root <path>` | Create a project and start it |
| `devhub import <path> [--apply]` | Run a Hono project in an isolated dev container |
| `devhub project discover\|add\|list\|show\|remove` | Detect and register projects in place |
| `devhub project start\|stop\|restart\|check\|status\|logs <id>` | Project lifecycle, status and merged logs |
| `devhub env plan\|attach\|handoff` | [Use existing Git worktrees](docs/feature-environments.md#agent-worktrees) and recover a mission |
| `devhub env create\|integrate\|list\|status\|start\|resume\|stop\|destroy` | Create or combine revisions, inspect and recover a mission |
| `devhub env bind\|adopt` | Preview a recipe or a registered application. Save with `--apply` |
| `devhub env machine` | [Plan and manage a disposable VM](docs/mission-vm.md) using the operator's pvecli context |
| `devhub exec <project> [--timeout S] -- <command>` | Run a command in the app container of a Docker project |
| `devhub proxy sync` | Write the Caddy sites of every project and reload Caddy |
| `devhub mcp --project PROJECT --mission ID` | Limit agent tools to one assignment. Use `devhub mcp --operator` for project administration |
| `devhub maintenance inventory\|scan\|scans\|changes\|preview\|apply\|validate\|activate` | Docker inventory, image scans and remediation |
| `devhub serve [--port 8040] [--dev \| --dev-origin URL]` / `devhub pair` | Loopback control panel API and one-time pairing code; `--dev` also starts the Vite panel on 5175 (reused if already running) |

**Make shortcuts:**

```bash
make dev                         # start core + async, then the control panel (Vite on 5175) and its API
make stop                        # stop all, keep volumes
make ps                          # status
make doctor                      # diagnostics
make pair                        # one-time pairing code for the panel
make mission-check               # isolated Git, MCP and Compose configuration checks
```

For a live acceptance run on an approved, disposable host, see the
[parallel mission exercise](docs/mission-acceptance.md).

## Database Management

```bash
devhub db create myapp                    # db=myapp, user=myapp, pass=myapp
devhub db create myapp myuser mypassword  # explicit credentials
devhub db list                            # list all databases
```

Default connection strings:

```text
PostgreSQL  postgres://test:test@localhost:5432/devhub
MySQL       mysql://test:test@localhost:3306/trading
MariaDB     mysql://root:root@localhost:3307
Redis       redis://localhost:6379
Meilisearch http://localhost:7700
Mailpit     smtp://localhost:1025
```

## Connecting External Projects

Any Docker Compose project can reach DevHub services by joining the shared
network:

```yaml
# in your project's docker-compose.yml
networks:
  dev-shared-net:
    external: true
```

Then reference services by container name: `infra-postgres`, `infra-mysql`,
`infra-redis`, `infra-meilisearch`, `infra-mailpit`, `infra-rabbitmq`.

The existing `data/scripts/connect-project-network.sh <container>` helper can
connect a running application container to `dev-shared-net`. Application lifecycle
is managed in its own repository.

## Configuration

Copy `.env.example` to `.env` and override any default:

```bash
cp .env.example .env
```

Ports and service credentials are configurable; `MEILI_IMAGE` overrides the search image. Common variables:

```dotenv
POSTGRES_PORT=5432
MYSQL_PORT=3306
MYSQL_ROOT_PASSWORD=root
MARIADB_PORT=3307
MARIADB_ROOT_PASSWORD=root
REDIS_PORT=6379
MEILI_PORT=7700
MAILPIT_UI_PORT=8025
```

### Redis ACL provisioning

`REDIS_ACL_FILE` is a path **inside the Redis container**, normally under `/data`
(the existing named volume). Leave it empty on a fresh local installation to use
Redis's built-in default user. This default permits unauthenticated access from
localhost and containers on the shared network.

For an ACL deployment, provision a private ACL file in that volume, readable by
the Redis user, then set `REDIS_ACL_FILE=/data/users.acl` in the ignored `.env`.
Do not commit ACL contents or credentials. A configured missing or invalid file
must fail startup; DevHub never silently disables it or creates replacement rules.
Existing deployments must keep their current path and users. Changing users with
`ACL SETUSER` requires `ACL SAVE` for persistence when using an external ACL file
([Redis ACL documentation](https://redis.io/docs/latest/management/security/acl/)).
The default health probe requires that the default user can execute `PING`.

### RabbitMQ identity and logs

RabbitMQ uses hostname `infra-rabbitmq`, node `rabbit@infra-rabbitmq` and the
existing `/var/lib/rabbitmq` volume. Keep that identity when recreating a container;
changing it can select an empty node directory. No temporary override is needed.

All ten services use `json-file` logs with at most three files of 10 MiB each.
Mailpit, Adminer and Dozzle are pinned to the versions and image digests observed
on this host, without an upgrade. These settings apply on a later container
recreation, not to containers already running.

The local consolidation inventory and pending application changes are recorded
in [the maintenance report](docs/maintenance.md).

### Validation

```bash
for script in bin/devhub install-remote.sh data/scripts/*.sh; do bash -n "$script"; done
shellcheck -x --severity=warning bin/devhub install-remote.sh data/scripts/*.sh
for profiles in core async core,async proxy; do
  COMPOSE_PROFILES="$profiles" docker compose --env-file .env.example -f compose.yml config --quiet
done
bats tests
```

The project-manager source has separate static and backend checks:

```bash
bun install --frozen-lockfile
bun run typecheck
python3 tests/backend-isolated.py
python3 tests/infra-contract.py
```

These checks do not start the controller, compile the frontend or recreate
containers. The infrastructure contract renders the retained profiles and
compares names, ports, mounts, network and RabbitMQ identity with the baseline.

Install ShellCheck and Bats to run these checks. CLI tests simulate Docker and
never change running services. `doctor` returns nonzero for missing, stopped,
starting or unhealthy services and missing networks, while still printing ports.
Services without a healthcheck are accepted when running.

## Troubleshooting

```bash
devhub doctor          # full diagnostics
devhub ps              # container status
devhub logs postgres   # follow a single service
```

- **Network missing**: `devhub up` and `devhub db create` create `dev-shared-net`.
  `devhub doctor` only inspects it and returns a failure when it is missing.
- **Port conflict**: edit `.env` and change the matching `*_PORT` variable.

## Releasing

DevHub follows [Semantic Versioning](https://semver.org/). The `VERSION` file at
the repo root is the single source of truth; `devhub version` prints it.

Cut a release from a clean `main`:

```bash
make release              # patch bump: 0.0.1 -> 0.0.2 (default)
make release BUMP=minor   # 0.0.x -> 0.1.0
make release BUMP=major   # 0.x.y -> 1.0.0
make release BUMP=1.0.0   # explicit version

# preview without touching anything
./data/scripts/release.sh patch --dry-run
```

The script bumps `VERSION`, commits `chore(release): vX.Y.Z`, creates an
annotated `vX.Y.Z` tag, and (after confirmation) pushes. Pushing the tag triggers
the `Release` workflow, which verifies the tag matches `VERSION`, builds a
tarball, and publishes the GitHub Release with auto-generated notes. Document
user-facing changes in `CHANGELOG.md`.

## Security

This stack is for **local development only**. Default credentials in
`.env.example` are intentionally simple. `.env` is gitignored and stays local.
Dozzle mounts the Docker socket for log access. Named volumes hold developer
data: do not remove them unless you want to delete local databases.

## License

[MIT](LICENSE)
