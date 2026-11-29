# Releasing Sparkline

## One version for the console, the agent and the web app

The console, the agent and the web app ship together under one version number. Sparkline follows
[Semantic Versioning](https://semver.org/spec/v2.0.0.html). While the version is 0.y.z:

- Raise the minor number (0.1.0 to 0.2.0) for a new feature or a breaking change.
- Raise the patch number (0.1.0 to 0.1.1) for a release that holds only fixes.

A breaking change is one that an operator has to act on. Examples are a config edit, a wire change that an
older console or agent cannot read, and a removed API route or command-line flag. From 1.0.0 on, a breaking
change raises the major number.

Prereleases use `-alpha.N`, `-beta.N`, or `-rc.N` suffixes (for example `0.4.0-rc.1`).

## Where the version lives

| File | Field |
| --- | --- |
| `server/pyproject.toml` | `version` under `[project]`, for the console and the agent |
| `web/package.json` | `version`, for the web app |
| `web/package-lock.json` | `version` and `packages[""].version`, which `npm version` keeps equal to `web/package.json` |

The agent reports its installed version as `agent_version` in its node info. The console reports its own
version as `version` in `GET /api/v1/cluster` and `GET /healthz`. **Settings > About** shows both.
`sparkline --version`, `sparkline-agent --version`, and `sparkline-capture --version` print the installed
package version (and the 12-character build commit in container images).
`server/tests/test_release_version.py` fails when the version files disagree, when `CHANGELOG.md` has no
section for the version, or when that section has an Added, Changed, Deprecated or Removed heading and the
version is a patch release. Test fixtures use `0.0.0-fixture` so release bumps do not churn fixtures.

Each pull request that changes what a user sees adds one line under `## [Unreleased]` in `CHANGELOG.md`.

## Development, dogfooding, and verification

Sparkline uses trunk-based development on `main`:

1. **Feature / fix PRs** land directly on `main` (squash-merged) once CI passes (`server`, `web`, `deploy`,
   `e2e`, `docker`, CodeQL) and a quick sanity check is done:
   - UI / layout / demo changes: run `sparkline --demo` (or `--demo-mixed`, `--demo-first-run`) locally.
   - Collectors, benchmarks, systemd units, `install.sh`, root helpers, or multi-node flows: verify on a real
     DGX Spark before releasing.
   Every PR summary should list: **(a)** automated checks passed, **(b)** laptop `--demo` check, and
   **(c)** anything unverified that needs a real Spark.
2. **Dogfooding on `main`**: before cutting a release tag, upgrade a real cluster from `main` (or a `-rc.N`
   prerelease tag), confirm config/data preservation, and soak it cleanly.
3. **Release PRs** are cut directly from `main` and contain only the version bump and `CHANGELOG.md`
   finalization.

## Cut a release

1. On a new branch from `main`, set `version = "X.Y.Z"` (or `"X.Y.Z-rc.N"`) in `server/pyproject.toml`.
   Then set the web app's version:

   ```sh
   (cd web && npm version X.Y.Z --no-git-tag-version)
   ```

2. In `CHANGELOG.md`, rename `## [Unreleased]` to `## [X.Y.Z] - YYYY-MM-DD` with today's date (include an
   **Upgrading** subsection describing upgrade order and any rollback steps). Add an empty `## [Unreleased]`
   above it. At the bottom, point `[Unreleased]` at `vX.Y.Z...HEAD`, and add an `[X.Y.Z]` link to the
   release.
3. Run the checks in [DEV.md](../DEV.md#checks), open a pull request, and merge it into `main`.
4. Tag the commit that the release pull request made on `main`, by its SHA, and push the tag. Another pull
   request can merge after the release, so the tip of `main` may not be the release. In the first command,
   `<number>` is the release pull request's number.

   ```sh
   sha=$(gh pr view <number> --json mergeCommit --jq .mergeCommit.oid)
   git fetch origin
   git tag -a vX.Y.Z -m "Sparkline X.Y.Z" "$sha"
   git push origin vX.Y.Z
   ```

   The tag triggers `.github/workflows/image.yml`:
   - **`preflight`** verifies that the tag matches `vX.Y.Z` (or `-alpha.N`/`-beta.N`/`-rc.N`), is an ancestor
     of `origin/main`, matches `pyproject.toml`/`package.json`/`package-lock.json`, and has a dated
     `CHANGELOG.md` section *before* building or pushing any image.
   - **`image`** builds the multi-arch console container image, pushes `:X.Y.Z` (plus `:latest` and `:X.Y` for
     stable releases, never for prereleases) and `:sha-<short>`, and attaches GitHub build provenance
     attestations.
   - **`release`** builds `web/dist`, runs `deploy/release-tarball.sh` to produce `sparkline-X.Y.Z.tar.gz` and
     `SHA256SUMS`, attests the release assets, and creates the GitHub release (marked `--prerelease` for
     `-alpha`/`-beta`/`-rc` tags).
   - **`verify-release`** pulls the published container image to verify `/healthz` in `--demo` mode and
     verifies the downloaded GitHub release tarball against `SHA256SUMS`.

   You can verify provenance of a release artifact or image with the GitHub CLI:

   ```sh
   gh attestation verify sparkline-X.Y.Z.tar.gz --repo sfxnz/sparkline
   gh attestation verify oci://ghcr.io/sfxnz/sparkline:X.Y.Z --repo sfxnz/sparkline
   ```

5. Check that the release workflow succeeded on the repository's **Releases** page. If creating the release
   by hand after fixing a failure:

   ```sh
   git checkout vX.Y.Z && (cd web && npm ci && npm run build)
   deploy/release-notes.sh X.Y.Z > notes.md && deploy/release-tarball.sh X.Y.Z assets \
   	&& gh release create vX.Y.Z --verify-tag --title "Sparkline X.Y.Z" --notes-file notes.md \
   		assets/sparkline-X.Y.Z.tar.gz assets/SHA256SUMS
   ```

## Container image tags (`latest` vs `main`)

- `ghcr.io/sfxnz/sparkline:latest` and `:X.Y` track the latest **stable** release tag (`vX.Y.Z`), matching
  what `sparkline update` installs.
- `ghcr.io/sfxnz/sparkline:main` and `:sha-<short>` track every push to `main` (unreleased staging builds).
- Prerelease tags (`vX.Y.Z-rc.N`) publish only `:X.Y.Z-rc.N` and `:sha-<short>`, never `:latest` or `:X.Y`.

## Console/agent compatibility and upgrade order

Each release keeps the console compatible with agents from the current and previous minor release (`N-1`).
An older console can misread a newer agent, and the **Upgrading** part of each `CHANGELOG.md` section says
how. Always upgrade the console first, then each agent.

On the console host, run:

```sh
sudo sparkline update
```

It installs the latest stable release over the console and then the agent on that host, as `install.sh`
installed them. `install.sh` stages each new Python venv under `/opt/sparkline/venvs/<timestamp>-<pid>`,
checks `sparkline --version` and `sparkline-agent --version`, and flips the `/opt/sparkline/venv` symlink
atomically while keeping the previous venv for recovery. Then `sparkline update` asks each node in
`console.toml` whose agent is behind to update itself, all at once, and prints one line per node. Run it
again after fixing a node that failed: nodes already up to date are skipped.

To install a specific release (including a `-rc.N` prerelease) or roll back on one host at a time:

```sh
sudo sparkline update --version X.Y.Z-rc.1 --this-host
sudo sparkline update --version 0.3.0 --allow-downgrade --this-host
```

Because remote agents only install the latest release via `POST /api/v1/update`, `--version` requires
`--this-host` when remote nodes are configured in `console.toml`. Before downgrading, check the
**Upgrading** section in `CHANGELOG.md` for any config keys that the older version rejects.

A node updates itself through `sparkline-update.path` and `sparkline-update.service`, which `install.sh agent`
installs from 0.1.2 on. Agents older than 0.1.2 lack them and show `needs_manual_update`: run
`sudo sparkline update` once on a 0.1.1 node, and the installer from a checkout on an older one. On a node,
`sudo sparkline update` updates only that node. Versions older than 0.1.1 have no `sparkline update`, and
Docker Compose does not use it.

To upgrade from a checkout, on the console host, check out the new tag and run the installer:

```sh
git fetch --tags && git checkout vX.Y.Z
(cd web && npm ci && npm run build)
sudo ./install.sh console
```

With Docker Compose, run `docker compose -f deploy/docker-compose.yml pull && docker compose -f deploy/docker-compose.yml up -d`
(or `up -d --build` from source) in place of `install.sh console`.

Then, on each node, from a checkout of the same tag:

```sh
git fetch --tags && git checkout vX.Y.Z
sudo ./install.sh agent
```

`install.sh` replaces the code and the systemd units, and keeps the config and the data. If the node runs
benchmarks, add `--enable-benchmarks`, because without it the agent becomes monitor-only (and similarly keep
`--enable-tune` / `--enable-serving` if enabled). `deploy/install-cluster.sh` installs the agents before the
console, so run `install.sh` on each host to upgrade.
