#!/usr/bin/env python3
"""Model-check BenchLifecycle.tla with TLC under each network scenario and compare with EXPECTED_BROKEN.

    python3 formal/bench-lifecycle/check.py            # every scenario
    python3 formal/bench-lifecycle/check.py Reliable   # one scenario

Needs Java 11+. TLC (tla2tools.jar, pinned below) is fetched once into formal/.tools/ (gitignored).
For each scenario TLC runs with every rule; a broken rule is reported with its shortest path, taken
out, and TLC runs again, so one break does not hide another. Exit status: 0 when every result
matches EXPECTED_BROKEN, 1 when one differs (a new break, a known one that no longer happens, or a known
rule that now breaks by another path), 2 when TLC could not run.
"""

from __future__ import annotations

import hashlib
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
SPEC = "BenchLifecycle"
TLC_VERSION = "1.7.4"
TLC_URL = f"https://github.com/tlaplus/tlaplus/releases/download/v{TLC_VERSION}/tla2tools.jar"
TLC_SHA256 = "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88"
JAR = HERE.parent / ".tools" / f"tla2tools-{TLC_VERSION}.jar"

SCENARIOS = {
    "Reliable": "every request and reply arrives",
    "SlowStart": "the console's start request can time out after the agent accepted the job",
    "LostCancel": "a cancel request can fail",
}

# The rule, split by the console step that stopped tracking the node (BenchLifecycle.tla).
RULES = {
    "TypeOK": "every variable holds a value of its type",
    "NoOrphan_StartFailed": "no job is left running after a start request failed",
    "NoOrphan_ServerNotReady": "no job is left running after the RDMA server was not ready in time",
    "NoOrphan_ServerEndedEarly": "no job is left running after the RDMA server ended before its client",
    "NoOrphan_ClientStartFailed": "no job is left running after the RDMA client start failed",
    "NoOrphan_CancelTimeout": "no job is left running after an agent did not confirm a cancel in time",
    "NoOrphan_NodeLost": "no job is left running after the console lost contact with a node",
    "NoOrphan_NodeReport": "no job is left running after a node's report ended the run",
    "NoOrphan_UserCancel": "no job is left running after the user cancelled",
}

# Actions that may never fire in a scenario (its constants switch them off). Any other action that never
# fires means the model no longer reaches that code path, and its rules would pass vacuously.
MAY_NOT_FIRE = {"Reliable": {"CancelIsLost"}, "SlowStart": {"CancelIsLost"}, "LostCancel": set()}

# Known findings at the sync commit (see .claude/skills/verify-bench-lifecycle/SKILL.md), each with the
# action names of its shortest path. Every (scenario, rule) not listed must hold, and a listed rule that
# breaks by another path is reported as NEW: the same rule can break for a new reason. Change an entry
# only after confirming the change in the code.
EXPECTED_BROKEN: dict[tuple[str, str], str] = {}


def die(msg: str) -> None:
    print(msg, file=sys.stderr)
    sys.exit(2)


def tlc_jar() -> Path:
    if not JAR.is_file():
        JAR.parent.mkdir(parents=True, exist_ok=True)
        print(f"fetching TLC {TLC_VERSION} from {TLC_URL}", file=sys.stderr)
        tmp = JAR.with_suffix(".part")
        with urllib.request.urlopen(TLC_URL, timeout=60) as r, open(tmp, "wb") as f:
            shutil.copyfileobj(r, f)
        tmp.rename(JAR)
    digest = hashlib.sha256(JAR.read_bytes()).hexdigest()
    if digest != TLC_SHA256:
        JAR.unlink()
        die(f"{JAR} has sha256 {digest}, expected {TLC_SHA256}; deleted it")
    return JAR


def config_without(cfg: str, dropped: set[str]) -> str:
    keep = [ln for ln in cfg.splitlines() if ln.strip() not in dropped]
    return "\n".join(keep) + "\n"


def parse_trace(out: str) -> list[tuple[str, dict[str, str]]]:
    """[(action, {var: value})] from TLC's error trace."""
    steps: list[tuple[str, dict[str, str]]] = []
    var = None
    for ln in out.splitlines():
        m = re.match(r"^State \d+: <(\w+)", ln)
        if m:
            steps.append((m.group(1), {}))
            var = None
        elif steps and (m := re.match(r"^/\\ (\w+) = (.*)$", ln)):
            var = m.group(1)
            steps[-1][1][var] = m.group(2).strip()
        elif steps and var and ln.startswith("  "):
            steps[-1][1][var] += " " + ln.strip()
        elif not ln.strip():
            var = None
    return steps


def show_trace(steps: list[tuple[str, dict[str, str]]]) -> str:
    lines, prev = [], {}
    for i, (action, vals) in enumerate(steps, 1):
        changed = {k: v for k, v in vals.items() if prev.get(k) != v}
        what = ", ".join(f"{k}={v}" for k, v in sorted(changed.items())) if prev else "initial state"
        lines.append(f"      {i:2}. {action:<24} {what}")
        prev = vals
    return "\n".join(lines)


def run_scenario(java: str, jar: Path, scenario: str) -> tuple[dict[str, tuple[str, str, str]], list[str]]:
    """({rule: ("holds" | "broken", detail, path)}, actions that never fired) for one scenario. path: the
    shortest path's action names after Initial, or "" when the rule holds."""
    cfg = (HERE / f"{scenario}.cfg").read_text()
    rules = [r for r in RULES if re.search(rf"^\s+{r}\s*$", cfg, re.M)]
    results: dict[str, tuple[str, str, str]] = {}
    dropped: set[str] = set()
    with tempfile.TemporaryDirectory(prefix="tlc-") as tmp:
        while True:
            cfg_path = Path(tmp) / f"{scenario}.cfg"
            cfg_path.write_text(config_without(cfg, dropped))
            p = subprocess.run(
                [java, "-XX:+UseParallelGC", "-cp", str(jar), "tlc2.TLC", "-workers", "1", "-coverage", "60",
                 "-metadir", str(Path(tmp) / "states"), "-config", str(cfg_path), f"{SPEC}.tla"],
                cwd=HERE, capture_output=True, text=True, timeout=600,
            )
            out = p.stdout + p.stderr
            broken = re.search(r"^Error: Invariant (\w+) is violated", out, re.M)
            if broken:
                rule = broken.group(1)
                steps = parse_trace(out)
                results[rule] = ("broken", show_trace(steps), " ".join(a for a, _ in steps[1:]))
                dropped.add(rule)
                continue
            if "Model checking completed. No error has been found." in out:
                states = re.search(r"(\d[\d,]*) distinct states found", out)
                for r in rules:
                    if r not in results:
                        results[r] = ("holds", f"{states.group(1) if states else '?'} distinct states", "")
                fired = re.findall(rf"^<(\w+) line .* of module {SPEC}>: \d+:(\d+)$", out, re.M)
                if not fired:
                    die(f"no action coverage in TLC's output for {scenario}")
                dead = [a for a, n in fired if int(n) == 0 and a not in MAY_NOT_FIRE[scenario]]
                return results, dead
            print(out, file=sys.stderr)
            die(f"TLC did not finish cleanly on {scenario} (exit {p.returncode}); output above")


def main() -> None:
    java = shutil.which("java")
    if java is None:
        die("java not found: install a JRE 11+ (e.g. `sudo apt install default-jre-headless`)")
    jar = tlc_jar()
    wanted = sys.argv[1:] or list(SCENARIOS)
    unknown = [s for s in wanted if s not in SCENARIOS]
    if unknown:
        die(f"unknown scenario(s) {unknown}; choose from {list(SCENARIOS)}")
    surprises = 0
    for scenario in wanted:
        print(f"\n== {scenario}: {SCENARIOS[scenario]}")
        results, dead = run_scenario(java, jar, scenario)
        for action in dead:
            surprises += 1
            print(f"  [NEW] action {action} never fires: the model no longer reaches that code path")
        for rule, (got, detail, path) in results.items():
            known_path = EXPECTED_BROKEN.get((scenario, rule))
            expect = "holds" if known_path is None else "broken"
            other_path = got == expect == "broken" and path != known_path
            mark = "ok " if got == expect and not other_path else "NEW"
            surprises += mark == "NEW"
            known = " (known finding)" if got == expect == "broken" and not other_path else ""
            print(f"  [{mark}] {rule}: {got}{known} - {RULES[rule]}")
            if other_path:
                print(f"      by a different shortest path than the known finding's:\n      known: {known_path}")
            if got == "broken":
                print(f"      shortest path:\n{detail}")
            elif got != expect:
                print(f"      expected broken; {detail}. Fixed? Confirm in the code, then update EXPECTED_BROKEN.")
    print(f"\n{'all results match EXPECTED_BROKEN' if not surprises else f'{surprises} result(s) differ'}")
    sys.exit(1 if surprises else 0)


if __name__ == "__main__":
    main()
