#!/usr/bin/env python3
"""Fake `docker` CLI: the housekeeping of the benchmark runner (ps -aq --filter label=..., rm -f ID|NAME) and
the commands of the serve runner (pull, build, run, ps --format, logs, stop, rm, image inspect).

State: $FAKE_DOCKER_STATE is a JSON file {"containers": [...], "calls": [[argv...]]}. A container is
{"id", "run", "node"} (a benchmark's) or {"name", "labels", "state", "status", "logs"} (created here by
`run`). Without the file the fake knows no containers and records nothing, so tests never touch the real
Docker daemon. Several fakes (and the test) update the state concurrently: each read-modify-write holds an
flock on <state>.lock, and the file is replaced atomically so a plain reader never sees it half-written.

A test scripts a command through the state, keyed by "pull", "build", "download" (`run --rm`), "run"
(`run -d`), "ps", "logs", "stop", "rm" or "image": "fail": {key: [lines]} prints the lines and exits 1,
"hang": [keys] never returns. "images": {tag: recipe label} are the images `build` made or a test planted.
"""

import fcntl
import json
import os
import re
import signal
import sys

path = os.environ.get("FAKE_DOCKER_STATE")
state = {"containers": [], "calls": []}
if path:
    lock = open(path + ".lock", "a")  # noqa: SIM115 - held until the process exits
    fcntl.flock(lock, fcntl.LOCK_EX)
if path and os.path.exists(path):
    with open(path) as f:
        state = json.load(f)
args = sys.argv[1:]
state["calls"].append(args)
key = {"run": "run" if "-d" in args else "download"}.get(args[0], args[0])
out, code = [], 0


def labels(c):
    return c.get("labels") or {"sparkline.bench": c["run"], "sparkline.node": c["node"]}


def names(c):
    return (c.get("id"), c.get("name") or f"sparkline-bench-{c['run']}")


def named(targets):
    return [c for c in state["containers"] if set(names(c)) & set(targets)]


def following(flag):
    return [args[i + 1] for i, a in enumerate(args[:-1]) if a == flag]


if key in state.get("fail", {}):
    out, code = state["fail"][key], 1
elif args[0] == "ps":
    wanted = [f.removeprefix("label=") for f in following("--filter")]
    template = (following("--format") or ["{{.ID}}"])[0]
    for c in state["containers"]:
        tags = labels(c)
        if all(
            (w in tags) if "=" not in w else tags.get(w.split("=", 1)[0]) == w.split("=", 1)[1]
            for w in wanted
        ):
            row = template.replace("{{.ID}}", str(c.get("id"))).replace("{{.Names}}", names(c)[1])
            row = row.replace("{{.State}}", c.get("state", "running")).replace(
                "{{.Status}}", c.get("status", "Up")
            )
            for label in re.findall(r'\{\{\.Label "([^"]+)"\}\}', row):
                row = row.replace(f'{{{{.Label "{label}"}}}}', tags.get(label, ""))
            out.append(row)
elif args[:2] == ["rm", "-f"]:
    gone = [c for c in named(args[2:]) if not c.get("stuck")]
    state["containers"] = [c for c in state["containers"] if c not in gone]
elif args[0] == "stop":
    for c in named(args[1:]):
        c.update(state="exited", status="Exited (143) 1 second ago")
elif args[0] == "logs":
    for c in named(args[-1:]):
        out = c.get("logs", [])[-int(following("--tail")[0]) :]
elif args[:2] == ["image", "inspect"]:
    if args[-1] in state.get("images", {}):
        out = [state["images"][args[-1]]]
    else:
        out, code = ["", f"Error response from daemon: No such image: {args[-1]}"], 1
elif args[0] == "build":
    tagged = dict(pair.split("=", 1) for pair in following("--label"))
    state.setdefault("images", {})[following("-t")[0]] = tagged.get("sparkline.serve.recipe", "")
elif args[0] == "run":
    container = {
        "name": following("--name")[0],
        "labels": dict(pair.split("=", 1) for pair in following("--label")),
        "state": "running",
        "status": "Up 1 second",
        "logs": [],
        # `-e HF_TOKEN` alone: docker copies the value from the CLI's environment.
        "hf_token": os.environ.get("HF_TOKEN") if "HF_TOKEN" in following("-e") else None,
    }
    if key == "run":
        out = ["0" * 64]
    if key == "run" or key in state.get("hang", []):  # a download's container goes when it ends (--rm)
        state["containers"].append(container)

if path:
    tmp = f"{path}.{os.getpid()}.tmp"
    with open(tmp, "w") as f:
        json.dump(state, f)
    os.replace(tmp, path)
    fcntl.flock(lock, fcntl.LOCK_UN)
print("\n".join(out), flush=True)
if key in state.get("hang", []):
    signal.pause()
sys.exit(code)
