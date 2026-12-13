#!/usr/bin/env python3
"""Prove the installed CLI on a disposable Adminer application, without builds."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
import fcntl
import hashlib
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import tempfile
import time
import urllib.request
import uuid

fixture = runpy.run_path(str(Path(__file__).with_name("feature-environments.py")))
run, wait_http, repo = (fixture[key] for key in ("run", "wait_http", "REPO"))
docker = ["docker", "--host=unix:///var/run/docker.sock"]
template = repo / "data/examples/adminer.v1.json"


def main():
    cli = Path(os.environ.get("DEVHUB_TEST_CLI", repo / "bin/devhub")).absolute()
    clean = {k: v for k, v in os.environ.items()
             if not k.startswith(("DEVHUB_", "COMPOSE_", "DOCKER_", "GIT_", "BUILDX_"))}
    root = Path(tempfile.mkdtemp(prefix="devhub-handoff-", dir=os.environ.get("TMPDIR") or "/var/tmp"))
    print(f"Test state (kept on failure): {root}", flush=True)
    with ExitStack() as cleanup:
        project = "dh-reference-" + uuid.uuid4().hex
        app = root / "sources/adminer"
        shutil.copytree(repo / "data/examples/adminer", app)

        def git(*args):
            return run(["git", "-C", str(app), "-c", "core.hooksPath=/dev/null",
                        "-c", "commit.gpgSign=false", "-c", "user.name=fixture",
                        "-c", "user.email=fixture@example.invalid", *args],
                       env=dict(clean, GIT_CONFIG_GLOBAL="/dev/null", GIT_CONFIG_NOSYSTEM="1")).stdout.strip()

        git("init", "--initial-branch=main")
        refs = {}
        for branch in ("primary", "alpha", "beta"):
            if branch != "primary":
                git("switch", "-c", branch, "main")
            (app / "branch.txt").write_text(branch + "\n")
            git("add", "compose.yml", "branch.txt")
            git("commit", "-m", branch)
            refs[branch] = git("rev-parse", "HEAD")
        git("switch", "main")
        primary = [*docker, "compose", "--env-file", "/dev/null", "-p", project, "-f", str(app / "compose.yml")]

        def compose(*args):
            return run([*primary, *args], env=clean).stdout.strip()

        def db_command(statement):
            return ["psql", "-XAt", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "example", "-c", statement]

        def primary_db(sql):
            return compose("exec", "-T", "db", *db_command(sql))

        # Only the randomly named reference project owns these disposable volumes.
        cleanup.callback(compose, "down", "--volumes")
        baseline = time.monotonic()
        compose("up", "-d", "--no-build", "--pull", "never", "--wait")
        original = "http://" + compose("port", "app", "8080")
        assert original.startswith("http://127.0.0.1:")
        read = "SELECT marker FROM branch_probe ORDER BY marker"

        def seed(name):
            assert name in refs
            return f"CREATE TABLE branch_probe(marker text PRIMARY KEY); INSERT INTO branch_probe VALUES ('{name}')"

        primary_db(seed("primary"))

        def check_app(url, marker):
            assert b"Adminer" in wait_http(url + "/")[1]
            with urllib.request.urlopen(url + "/branch.txt", timeout=5) as response:
                assert response.read().decode().strip() == marker

        check_app(original, "primary")
        print(f"Primary Compose start and check: {time.monotonic() - baseline:.1f}s", flush=True)
        for user in ("first", "second"):
            start = time.monotonic()
            home = root / user
            home.mkdir(mode=0o700)
            source = app
            if user == "second":
                source = home / "other checkout"
                git("clone", "--no-local", str(app), str(source))
            env = dict(clean, HOME=str(home), XDG_STATE_HOME=str(home / "state"),
                       XDG_CONFIG_HOME=str(home / "config"), XDG_RUNTIME_DIR=str(home / "runtime"),
                       DEVHUB_WORKTREE_ROOT=str(home / "worktrees"))
            run([str(cli), "root", "add", str(source), "--json"], env=env)

            def command(*args, expected=0):
                result = subprocess.run([str(cli), "env", *args, "--json"], text=True,
                                        capture_output=True, env=env, timeout=300)
                if not result.stdout:
                    raise AssertionError((args[0], result.returncode, result.stderr[:300]))
                reply = json.loads(result.stdout)
                if result.returncode != expected:
                    raise AssertionError((args[0], result.returncode, reply.get("error"),
                                          reply.get("data", {}).get("operation")))
                assert reply["version"] == 1
                return reply.get("data", reply.get("error"))

            bind = ["bind", "demo", str(template), "--repo", f"app={source}"]
            plan = command(*bind)
            assert not plan["applied"] and not Path(plan["path"]).exists()
            bound = command(*bind, "--apply")
            assert bound == dict(plan, applied=True)
            assert Path(bound["path"]).stat().st_mode & 0o777 == 0o600
            assert command(*bind, "--apply", expected=1)["code"] == "recipe_conflict"

            def create_args(branch):
                ref = branch if user == "first" else "origin/" + branch
                return ["create", "demo", "--feature", branch, "--base", ref,
                        "--idempotency-key", "demo-" + branch]

            def interrupt_create():
                # Hold the real per-repository lock so the CLI cannot race past allocation.
                locks = home / "state/devhub/feature-locks"
                locks.mkdir(exist_ok=True, mode=0o700)
                name = hashlib.sha256(os.fsencode((source / ".git").resolve())).hexdigest()
                with (locks / f"repo-{name}.lock").open("w") as lock:
                    fcntl.flock(lock, fcntl.LOCK_EX)
                    child = subprocess.Popen([str(cli), "env", *create_args("alpha"), "--json"],
                                             env=env, stdout=subprocess.DEVNULL)
                    try:
                        deadline = time.monotonic() + 15
                        while child.poll() is None and time.monotonic() < deadline:
                            allocated = command("list")
                            if allocated and allocated[0].get("operation", {}).get("step") == "git:app":
                                break
                            time.sleep(0.05)
                        else:
                            raise AssertionError("Did not observe the Git allocation barrier")
                    finally:
                        child.terminate()
                        child.wait(timeout=10)
                replay = command(*create_args("alpha"), expected=1)
                assert replay["operation"]["state"] == "interrupted"
                assert replay["id"] == allocated[0]["id"] and len(command("list")) == 1
                return replay["id"]

            def query(record, statement):
                response = run([str(cli), "env", "exec", record["id"], "--service", "db",
                                "--json", "--", *db_command(statement)], env=env)
                return json.loads(response.stdout)["data"]["stdout"].strip()

            def remove_all():
                with ExitStack() as removals:
                    for record in command("list"):
                        removals.callback(command, "destroy", record["id"], "--purge-data", "--remove-worktrees")
                assert not any((home / "worktrees").glob("*"))

            with ExitStack() as features:
                features.callback(remove_all)
                names = ["alpha", "beta"] if user == "first" else ["alpha"]
                interrupted_id = interrupt_create() if user == "first" else None

                def start_branch(branch):
                    if branch == "alpha" and interrupted_id:
                        return command("start", interrupted_id)
                    return command(*create_args(branch))

                with ThreadPoolExecutor(max_workers=2) as pool:
                    records = list(pool.map(start_branch, names))
                urls = {original}
                volumes = set()
                for name, record in zip(names, records):
                    assert record["observed"] == "ready" and record["repos"][0]["sha"] == refs[name]
                    assert command("status", record["id"])["observed"] == "ready"
                    url = record["preview"]["url"]
                    assert url not in urls and url.startswith("http://127.0.0.1:")
                    urls.add(url)
                    names_here = {v["name"] for v in record["resources"]["volumes"]}
                    assert len(names_here) == 2 and not names_here.intersection(volumes)
                    volumes.update(names_here)
                    check_app(url, name)
                    assert command("test", record["id"])["operation"]["state"] == "succeeded"
                    query(record, seed(name))
                for name, record in zip(names, records):
                    assert query(record, read) == name
                assert primary_db(read) == "primary"
                elapsed = time.monotonic() - start
                print(f"{user}: {len(records)} branches, HTTP, app to PostgreSQL and separate SQL markers in {elapsed:.1f}s", flush=True)
                for branch, record in zip(names, records):
                    ids = [container["id"] for container in record["resources"]["containers"]]
                    stats = run([*docker, "stats", "--no-stream", "--format", "{{.Name}} {{.MemUsage}} {{.CPUPerc}}", *ids], env=env)
                    print(branch, stats.stdout.strip(), flush=True)
                if user == "second":
                    assert elapsed <= 600
                    continue
                alpha, beta = records
                key = alpha["id"]
                assert command(*create_args("alpha"))["id"] == key and len(command("list")) == 2
                assert command("stop", key)["observed"] == "stopped"
                resumed = command("start", key)
                assert resumed["observed"] == "ready" and query(resumed, read) == "alpha"
                check_app(resumed["preview"]["url"], "alpha")
                dirty = Path(alpha["repos"][0]["path"]) / "work-in-progress.txt"
                dirty.write_text("local change")
                try:
                    blocked = command("destroy", key, "--remove-worktrees", expected=1)
                    assert blocked["operation"]["error"]["code"] == "dirty_worktree"
                    assert dirty.read_text() == "local change"
                finally:
                    dirty.unlink(missing_ok=True)
                retired = command("destroy", key)
                assert retired["observed"] == "destroyed" and len(retired["resources"]["volumes"]) == 2
                assert Path(alpha["repos"][0]["path"]).exists()
                check_app(beta["preview"]["url"], "beta")
                assert query(beta, read) == "beta"
                check_app(original, "primary")
                assert primary_db(read) == "primary"
                print("PASS: replay, restart, dirty file protection, retention and primary continuity", flush=True)
        assert not git("status", "--porcelain") and git("rev-parse", "HEAD") == refs["primary"]
        assert primary_db(read) == "primary"
    shutil.rmtree(root)
    print("PASS: local handoff under two isolated homes on one Docker host")


if __name__ == "__main__":
    main()
