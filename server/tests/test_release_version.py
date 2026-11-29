import json
import os
import re
import subprocess
import sys
import tomllib
from pathlib import Path

from sparkline.common.version import PACKAGE_VERSION, format_cli_version, read_build_sha

ROOT = Path(__file__).resolve().parents[2]


def versions() -> dict[str, str]:
    project = tomllib.loads((ROOT / "server/pyproject.toml").read_text())["project"]
    lock = json.loads((ROOT / "web/package-lock.json").read_text())
    return {
        "server/pyproject.toml": project["version"],
        "web/package.json": json.loads((ROOT / "web/package.json").read_text())["version"],
        "web/package-lock.json": lock["version"],
        'web/package-lock.json packages[""]': lock["packages"][""]["version"],
    }


def test_console_agent_and_web_share_one_version() -> None:
    found = versions()
    assert len(set(found.values())) == 1, f"versions differ, bump them together (docs/RELEASING.md): {found}"


def test_changelog_has_a_section_for_the_version() -> None:
    version = versions()["server/pyproject.toml"]
    sections = re.findall(r"^## \[([^\]]+)\]", (ROOT / "CHANGELOG.md").read_text(), re.MULTILINE)
    assert version in sections, f"CHANGELOG.md has no '## [{version}]' (docs/RELEASING.md): {sections}"


def test_a_release_that_adds_or_changes_behaviour_raises_the_minor_number() -> None:
    version = versions()["server/pyproject.toml"]
    changelog = (ROOT / "CHANGELOG.md").read_text()
    section = changelog.split(f"## [{version}]", 1)[1].split("\n## [", 1)[0]
    more_than_fixes = sorted(
        {"Added", "Changed", "Deprecated", "Removed"} & set(re.findall(r"^### (.+)$", section, re.M))
    )
    assert not more_than_fixes or version.split("-", 1)[0].endswith(".0"), (
        f"{version} has {' and '.join(more_than_fixes)} entries, so it is a minor release (docs/RELEASING.md)"
    )


def test_read_build_sha_and_format_cli_version() -> None:
    assert read_build_sha({}) is None
    assert read_build_sha({"SPARKLINE_BUILD_SHA": "not-a-sha"}) is None
    assert read_build_sha({"SPARKLINE_BUILD_SHA": "short"}) is None
    sha = read_build_sha({"SPARKLINE_BUILD_SHA": "  ABCDEF12345799887766  "})
    assert sha == "abcdef123457"
    assert format_cli_version("sparkline", "0.3.0", None) == "sparkline 0.3.0"
    assert format_cli_version("sparkline", "0.3.0", sha) == "sparkline 0.3.0 (abcdef123457)"


def test_cli_version_flags_exit_zero_with_package_version() -> None:
    for mod, prog in (
        ("sparkline.console.main", "sparkline"),
        ("sparkline.agent.main", "sparkline-agent"),
        ("sparkline.agent.capture", "sparkline-capture"),
    ):
        env = {**os.environ, "SPARKLINE_BUILD_SHA": "abcdef12345799887766"}
        run = subprocess.run(
            [sys.executable, "-c", f"from {mod} import main; raise SystemExit(main(['--version']))"],
            env=env,
            capture_output=True,
            text=True,
        )
        assert run.returncode == 0, run.stderr
        assert run.stdout.strip() == f"{prog} {PACKAGE_VERSION} (abcdef123457)"


def test_demo_agents_report_the_installed_version(tmp_path: Path) -> None:
    dist = tmp_path / "sparkline-9.9.9.dist-info"
    dist.mkdir()
    (dist / "METADATA").write_text("Metadata-Version: 2.1\nName: sparkline\nVersion: 9.9.9\n")
    code = (
        "from sparkline.console.demo_fleets import FLEETS\n"
        "for make in FLEETS['mixed'].values(): print(make(0.0, 1.0).info.agent_version)"
    )
    # The first sparkline dist-info on sys.path wins, and PYTHONPATH comes before site-packages.
    path = os.pathsep.join(filter(None, [str(tmp_path), os.environ.get("PYTHONPATH")]))
    env = {**os.environ, "PYTHONPATH": path}
    run = subprocess.run([sys.executable, "-c", code], env=env, capture_output=True, text=True, check=True)
    reported = run.stdout.split()
    assert set(reported) == {"9.9.9"}, f"demo agents report {reported}, not 9.9.9"


NOTES = ROOT / "deploy/release-notes.sh"
CHANGELOG = """# Changelog

## [Unreleased]

## [0.4.0-rc.1] - 2026-12-01

### Added

- A release candidate.

## [0.2.0] - unreleased

- Not out yet.

## [0.1.1] - 2026-11-06

### Fixed

- A 100% fix (#90).

## [0.1.0] - 2026-11-01

- The first release.

[Unreleased]: https://github.com/sfxnz/sparkline/compare/v0.1.1...HEAD
[0.1.1]: https://github.com/sfxnz/sparkline/releases/tag/v0.1.1
"""


def release_notes(version: str, tmp_path: Path) -> subprocess.CompletedProcess[str]:
    changelog = tmp_path / "CHANGELOG.md"
    changelog.write_text(CHANGELOG)
    return subprocess.run(["bash", str(NOTES), version, str(changelog)], capture_output=True, text=True)


def test_release_notes_are_the_versions_changelog_section(tmp_path: Path) -> None:
    run = release_notes("0.1.1", tmp_path)
    assert (run.returncode, run.stdout) == (0, "### Fixed\n\n- A 100% fix (#90).\n"), run.stderr


def test_release_notes_stop_before_the_link_references(tmp_path: Path) -> None:
    run = release_notes("0.1.0", tmp_path)
    assert (run.returncode, run.stdout) == (0, "- The first release.\n"), run.stderr


def test_release_notes_refuse_a_version_still_dated_unreleased(tmp_path: Path) -> None:
    run = release_notes("0.2.0", tmp_path)
    assert run.returncode != 0 and run.stdout == "" and "unreleased" in run.stderr


def test_release_notes_refuse_a_version_the_changelog_lacks(tmp_path: Path) -> None:
    run = release_notes("0.3.0", tmp_path)
    assert run.returncode != 0 and run.stdout == "" and "0.3.0" in run.stderr


def test_release_notes_accept_a_prerelease_heading(tmp_path: Path) -> None:
    run = release_notes("0.4.0-rc.1", tmp_path)
    assert (run.returncode, run.stdout) == (0, "### Added\n\n- A release candidate.\n"), run.stderr


def test_release_tarball_validates_semver_and_prerelease_versions(tmp_path: Path) -> None:
    script = str(ROOT / "deploy/release-tarball.sh")
    out = tmp_path / "assets"
    ok = subprocess.run(["bash", script, "0.4.0-rc.1", str(out), "HEAD"], capture_output=True, text=True)
    # Passes the version regex; without web/dist built yet, fails only on missing web/dist.
    if (ROOT / "web/dist/index.html").is_file():
        assert ok.returncode == 0, ok.stderr
        assert (out / "sparkline-0.4.0-rc.1.tar.gz").is_file()
        assert (out / "SHA256SUMS").is_file()
    else:
        assert "build web/dist first" in ok.stderr

    for bad in ("v0.4.0", "0.4", "0.4.0-foo.1"):
        err = subprocess.run(["bash", script, bad, str(out), "HEAD"], capture_output=True, text=True)
        assert err.returncode != 0 and "version must be" in err.stderr
