#!/usr/bin/env python3
"""Render only: prove retained shared infrastructure identity against main."""
import json
import os
import subprocess


def command(args, **kwargs):
    return subprocess.check_output(args, text=True, **kwargs)


def main_source():
    for ref in ("e8f5e5a",):
        result = subprocess.run(["git", "show", f"{ref}:compose.yml"], text=True, capture_output=True)
        if result.returncode == 0:
            return result.stdout
    raise AssertionError("Cannot find baseline e8f5e5a:compose.yml; use fetch-depth:0 before this check")


def render(profile, source=None):
    env = {key: os.environ[key] for key in ("PATH", "HOME", "DOCKER_CONFIG", "XDG_CONFIG_HOME") if key in os.environ}
    env["COMPOSE_PROFILES"] = profile
    args = ["docker", "compose", "--project-name", "dev-infra", "--project-directory", os.getcwd(), "--env-file", ".env.example", "-f", "-" if source else "compose.yml", "config", "--format", "json"]
    return json.loads(command(args, input=source, env=env))


source = main_source()
expected = {"postgres", "mysql", "mariadb", "redis", "meilisearch", "mailpit", "adminer", "dozzle", "rabbitmq"}
added_since_baseline = {"mariadb"}
# PostgreSQL moved from 16 to 17 on 2026-12-04 by copying its data to a new volume,
# infra_postgres17_data, which replaces the baseline's infra_postgres_data.
added_volumes = {"infra_mariadb_data", "infra_postgres17_data"}
moved_mounts = {("postgres", "infra_postgres_data"): "infra_postgres17_data"}


def mounts(name, service):
    """Service volumes with the sources of moved_mounts renamed to their new volume."""
    out = []
    for mount in service.get("volumes") or []:
        mount = dict(mount)
        mount["source"] = moved_mounts.get((name, mount.get("source")), mount.get("source"))
        out.append(mount)
    return out

for profile in ("core", "async", "core,async"):
    before, after = render(profile, source), render(profile)
    renamed = {old: new for (_, old), new in moved_mounts.items()}
    expected_volumes = {renamed.get(name, name): volume for name, volume in before["volumes"].items()}
    current_volumes = {name: volume for name, volume in after["volumes"].items() if name not in added_volumes or name in expected_volumes}
    assert expected_volumes.keys() == current_volumes.keys(), "Volume identity changed"
    for name, volume in expected_volumes.items():
        if name not in renamed.values():
            assert volume == current_volumes[name], f"Volume {name} changed"
    assert before["networks"] == after["networks"], "Network identity changed"
    assert before["services"].keys() == after["services"].keys() - added_since_baseline, "Profile membership changed"
    for name, service in before["services"].items():
        assert name in expected, f"Unexpected shared service: {name}"
        current = after["services"][name]
        for field in ("container_name", "profiles", "ports", "networks", "hostname"):
            assert service.get(field) == current.get(field), f"{profile}: {name} {field} changed"
        assert mounts(name, service) == (current.get("volumes") or []), f"{profile}: {name} volumes changed"
        assert current["logging"] == {"driver": "json-file", "options": {"max-size": "10m", "max-file": "3"}}, name
    if profile == "core,async":
        assert set(after["services"]) == expected
        postgres = after["services"]["postgres"]
        assert postgres["image"].startswith("devhub-postgres:17-pgvector-")
        assert postgres["build"]["context"] == os.path.join(os.getcwd(), "data", "postgres")
        assert postgres["pull_policy"] == "never"
        assert after["services"]["rabbitmq"]["environment"]["RABBITMQ_NODENAME"] == "rabbit@infra-rabbitmq"
        assert after["services"]["redis"]["command"][-2:] == ["--aclfile", ""]
        for name in ("mailpit", "adminer", "dozzle"):
            assert "@sha256:" in after["services"][name]["image"], name
    print(f"PASS infrastructure identity: {profile}")

# Caddy came after the baseline: pin its own identity instead.
caddy = render("proxy")["services"]
assert set(caddy) == {"caddy"}, "Profile membership changed: proxy"
caddy = caddy["caddy"]
assert caddy["container_name"] == "infra-caddy"
assert caddy["profiles"] == ["proxy"]
assert caddy["network_mode"] == "host"
assert "ports" not in caddy
assert caddy["environment"] == {"CADDY_HTTP_PORT": "80", "CADDY_ADMIN_PORT": "2019"}
assert "@sha256:" in caddy["image"]
assert caddy["logging"] == {"driver": "json-file", "options": {"max-size": "10m", "max-file": "3"}}
print("PASS infrastructure identity: proxy")
