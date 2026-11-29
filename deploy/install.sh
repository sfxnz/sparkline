#!/usr/bin/env bash
# Sparkline installer. One command per node:
#
#   sudo ./deploy/install.sh agent [--enable-benchmarks] [--enable-tune] [--enable-serving]   # every DGX Spark
#   sudo ./deploy/install.sh console                                                          # shows the agent on this host, or:
#   sudo ./deploy/install.sh console --nodes spark1=http://192.168.1.11:9750,spark2=http://192.168.1.12:9750
#   sudo ./deploy/install.sh uninstall [--purge]
#
# Safe to re-run: code and units are refreshed, existing config and data are never overwritten.
# Try it first with --dry-run (prints every action, changes nothing) or --destdir DIR (lays the files out
# under DIR, without users, ownership or systemd). Run ./deploy/install.sh --help for all options.

set -euo pipefail

usage() {
	cat <<'EOF'
Usage: install.sh [agent|console|uninstall] [options]

Modes:
  agent                 Install sparkline-agent on this node (default).
  console               Install the console (aggregator, API, web app) on this host.
  uninstall             Stop and remove services and code. Config and data stay unless --purge.

Options:
  --nodes LIST          console: id=url pairs, e.g. spark1=http://192.168.1.11:9750,spark2=http://192.168.1.12:9750
                        (default: the agent installed on this host).
  --agent-token TOKEN   Use this agent token instead of generating one (or set SPARKLINE_AGENT_TOKEN, which keeps
                        it out of the process list). Every agent and the console must share one agent token.
  --read-token TOKEN    agent: set a read-only bearer token in a new config (or set SPARKLINE_READ_TOKEN,
                        which keeps it out of the process list). Opens GET info/snapshot/history and WS stream.
  --generate-read-token agent: generate a read-only bearer token and write it to a new config.
  --peers LIST          agent: far ends of the ConnectX-7 rails as id=ip pairs, one per rail, so the UI can
                        name the links, e.g. spark2=10.0.8.2,spark2=10.0.9.2
  --enable-benchmarks   agent: allow benchmarks. Adds the agent to the docker group (root-equivalent) and lifts
                        the agent's CPU/memory caps for benchmark payloads. Without it the agent is monitor-only.
  --enable-tune         agent: allow one-click settings from the console's Recommendations tab. Installs a root
                        helper that applies and undoes three fixed settings when the agent asks: the GPU clock
                        cap, the CPU cap and the boot target. Without it the tab only shows the commands.
  --enable-serving      agent: allow the console to serve recipes on this node. Adds the agent to the docker
                        group (root-equivalent). Without it the agent refuses every serve request.
  --bind ADDR           Address written to a new config (default "auto": the private LAN IP of the default route).
  --port N              Port written to a new config (default 9750 agent, 9700 console).
  --prefix DIR          Install location for code and venv (default /opt/sparkline).
  --destdir DIR         Stage everything under DIR (for testing or packaging). Skips users, ownership, systemd.
  --dry-run             Print every action, change nothing.
  --no-next-steps       agent: end without the next steps. install-cluster.sh passes it: it runs them itself.
  --purge               uninstall: also delete /etc/sparkline, the data directories and the sparkline user.
  -y, --yes             Don't ask for confirmation.
  -h, --help            Show this help.
EOF
}

# --- arguments ----------------------------------------------------------------------------------------
MODE=agent
NODES=""
AGENT_TOKEN=${SPARKLINE_AGENT_TOKEN:-}
READ_TOKEN=${SPARKLINE_READ_TOKEN:-}
GEN_READ_TOKEN=0
ENABLE_BENCH=0
ENABLE_TUNE=0
ENABLE_SERVE=0
PEERS=""
BIND=""
PORT=""
PREFIX=/opt/sparkline
DESTDIR=""
DRY_RUN=0
NEXT_STEPS=1
PURGE=0
YES=0

die() {
	printf 'install.sh: error: %s\n' "$*" >&2
	exit 1
}
need_arg() { [[ $# -ge 2 && -n $2 ]] || die "$1 needs a value"; }

if [[ $# -gt 0 && $1 != -* ]]; then
	MODE=$1
	shift
fi
while [[ $# -gt 0 ]]; do
	case $1 in
	--nodes) need_arg "$@"; NODES=$2; shift ;;
	--agent-token) need_arg "$@"; AGENT_TOKEN=$2; shift ;;
	--read-token) need_arg "$@"; READ_TOKEN=$2; shift ;;
	--generate-read-token) GEN_READ_TOKEN=1 ;;
	--peers) need_arg "$@"; PEERS=$2; shift ;;
	--enable-benchmarks) ENABLE_BENCH=1 ;;
	--enable-tune) ENABLE_TUNE=1 ;;
	--enable-serving) ENABLE_SERVE=1 ;;
	--bind) need_arg "$@"; BIND=$2; shift ;;
	--port) need_arg "$@"; PORT=$2; shift ;;
	--prefix) need_arg "$@"; PREFIX=$2; shift ;;
	--destdir) need_arg "$@"; DESTDIR=$2; shift ;;
	--dry-run) DRY_RUN=1 ;;
	--no-next-steps) NEXT_STEPS=0 ;;
	--purge) PURGE=1 ;;
	-y | --yes) YES=1 ;;
	-h | --help) usage; exit 0 ;;
	*) die "unknown option: $1 (see --help)" ;;
	esac
	shift
done

case $MODE in agent | console | uninstall) ;; *) die "unknown mode: $MODE (agent, console or uninstall)" ;; esac
[[ $PREFIX == /* ]] || die "--prefix must be an absolute path"
if [[ -n $DESTDIR ]]; then
	[[ $DESTDIR == /* ]] || DESTDIR="$PWD/$DESTDIR"
	DESTDIR=${DESTDIR%/}
fi
[[ -z $PORT || $PORT =~ ^[0-9]+$ && $PORT -ge 1 && $PORT -le 65535 ]] || die "--port must be 1-65535"
[[ -z $BIND || $BIND =~ ^[A-Za-z0-9.:_-]+$ ]] || die "--bind must be an IP address, a hostname or \"auto\""
[[ -z $AGENT_TOKEN || $AGENT_TOKEN =~ ^[A-Za-z0-9_-]{16,256}$ ]] ||
	die "agent token must be 16-256 characters of A-Z a-z 0-9 _ -"
[[ -z $READ_TOKEN || $READ_TOKEN =~ ^[A-Za-z0-9_-]{16,256}$ ]] ||
	die "read token must be 16-256 characters of A-Z a-z 0-9 _ -"
[[ -z $READ_TOKEN || $GEN_READ_TOKEN == 0 ]] ||
	die "--read-token (or SPARKLINE_READ_TOKEN) and --generate-read-token cannot be used together"
[[ $MODE == agent || (-z $READ_TOKEN && $GEN_READ_TOKEN == 0) ]] ||
	die "--read-token and --generate-read-token only apply to agent"
[[ $MODE == console || -z $NODES ]] || die "--nodes only applies to console"
[[ $MODE == agent || $ENABLE_BENCH == 0 ]] || die "--enable-benchmarks only applies to agent"
[[ $MODE == agent || $ENABLE_TUNE == 0 ]] || die "--enable-tune only applies to agent"
[[ $MODE == agent || $ENABLE_SERVE == 0 ]] || die "--enable-serving only applies to agent"
[[ $MODE == agent || -z $PEERS ]] || die "--peers only applies to agent"
[[ $MODE == agent || $NEXT_STEPS == 1 ]] || die "--no-next-steps only applies to agent"
PEER_RE='[A-Za-z0-9_-]+=([0-9]{1,3}[.]){3}[0-9]{1,3}'
[[ -z $PEERS || $PEERS =~ ^$PEER_RE(,$PEER_RE)*$ ]] || die "--peers must look like spark2=10.0.8.2,spark2=10.0.9.2"
[[ $MODE == uninstall || $PURGE == 0 ]] || die "--purge only applies to uninstall"

# --- paths --------------------------------------------------------------------------------------------
REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
SVC_USER=sparkline
ETC=/etc/sparkline
UNIT_DIR=/etc/systemd/system
AGENT_DATA=/var/lib/sparkline-agent
CONSOLE_DATA=/var/lib/sparkline
VENV=$PREFIX/venv
DROPIN_DIR=$UNIT_DIR/sparkline-agent.service.d
DROPIN=$DROPIN_DIR/10-benchmarks.conf
TUNE_UNITS=(sparkline-tune.path sparkline-tune.service sparkline-tune-boot.service)
TUNE_REQUESTS=$AGENT_DATA/tune-requests
TUNE_STATE=/var/lib/sparkline-tune
SERVE_DROPIN=$DROPIN_DIR/20-serving.conf
BIN_DIR=/usr/local/bin
COMMANDS=(sparkline sparkline-agent sparkline-capture)
PY=${PYTHON:-python3}
CONFIG_KEPT=0 # an existing install: the summary skips the tokens and the first-install steps

# Real system changes (users, ownership, systemd) only as root and without --destdir. --dry-run shows
# them as if run by root.
IS_ROOT=0
[[ $(id -u) == 0 ]] && IS_ROOT=1
SYSTEM=0
[[ -z $DESTDIR && ($IS_ROOT == 1 || $DRY_RUN == 1) ]] && SYSTEM=1
if [[ $DRY_RUN == 0 && -z $DESTDIR && $IS_ROOT == 0 ]]; then
	die "run as root (sudo $0 $MODE ...), or try it with --dry-run or --destdir DIR"
fi

# --- helpers ------------------------------------------------------------------------------------------
say() { printf '==> %s\n' "$*"; }
info() { printf '    %s\n' "$*"; }
warn() { printf 'install.sh: warning: %s\n' "$*" >&2; }
skip() { printf '    skipped (%s): %s\n' "$1" "$2"; }
# A dry run as a normal user can't see a root-only config, so it would preview a fresh install.
if [[ $DRY_RUN == 1 && $IS_ROOT == 0 && -d $ETC && ! -r $ETC ]]; then
	warn "can't read $ETC as $(id -un): existing configs look absent below; use sudo for an exact preview"
fi

# Run a command, or print it under --dry-run.
run() {
	if [[ $DRY_RUN == 1 ]]; then
		printf '    +'
		printf ' %q' "$@"
		printf '\n'
	else
		"$@"
	fi
}

STAGE_NEW_VENV=""
cleanup_staged_venv() {
	if [[ -n $STAGE_NEW_VENV && -e $STAGE_NEW_VENV ]]; then
		rm -rf "$STAGE_NEW_VENV"
	fi
}
trap cleanup_staged_venv EXIT

# Staged path: the final path under --destdir.
p() { printf '%s%s' "$DESTDIR" "$1"; }

why_no_system() {
	if [[ -n $DESTDIR ]]; then echo "--destdir"; else echo "not root"; fi
}

confirm() {
	[[ $YES == 1 || $DRY_RUN == 1 ]] && return 0
	[[ -t 0 ]] || die "$1 Re-run with --yes to confirm non-interactively."
	local answer
	read -r -p "$1 [y/N] " answer
	[[ $answer == [yY] || $answer == [yY][eE][sS] ]] || die "cancelled"
}

new_token() { "$PY" -c 'import secrets; print(secrets.token_urlsafe(32))'; }

# Read one top-level string key from a TOML file (prints nothing if absent). Uses the stdlib parser.
toml_get() {
	"$PY" - "$1" "$2" <<'PYEOF'
import sys, tomllib
try:
    with open(sys.argv[1], "rb") as f:
        v = tomllib.load(f).get(sys.argv[2], "")
except OSError:
    v = ""
print(v if isinstance(v, (str, int)) else "")
PYEOF
}

# The token is shown on an interactive terminal only, so it never lands in a `| tee` log or a CI transcript.
TTY_OUT=0
[[ -t 1 ]] && TTY_OUT=1
token_line() {
	local label=$1 file=$2 key=$3
	if [[ $TTY_OUT == 1 ]]; then
		info "$label$(toml_get "$file" "$key")"
	else
		info "${label}not printed, because this output is not a terminal. To read it:"
		info "$(printf '%*s' "${#label}" '')sudo grep ^$key $file"
	fi
}

# The console URL that signs in: the console token rides in the fragment, which a browser never sends to a
# server. Read from the config here, so the token is never on a command line.
signin_link() {
	[[ $TTY_OUT == 1 ]] || return 0
	"$PY" - "$1" "$2" <<'PYEOF'
import sys, tomllib
from urllib.parse import quote
with open(sys.argv[2], "rb") as f:
    print(f"{sys.argv[1]}/login#token={quote(tomllib.load(f)['token'], safe='')}")
PYEOF
}

self_cmd() {
	local cmd="$0 $*"
	[[ $PREFIX == /opt/sparkline ]] || cmd+=" --prefix $PREFIX"
	if [[ -n $DESTDIR ]]; then cmd+=" --destdir $DESTDIR"; else cmd="sudo $cmd"; fi
	printf '%s' "$cmd"
}

dry_run_next() { info "To apply it, run the same command without --dry-run."; }

staged_note() {
	[[ $SYSTEM == 1 ]] || info "Staged with --destdir: nothing was started (see DEV.md, \"Deployment files\")."
}

# Write a file from stdin with mode/owner. Owner root:sparkline only when making system changes.
write_file() {
	local dst=$1 mode=$2 tmp
	if [[ $DRY_RUN == 1 ]]; then
		printf '    + write %s (mode %s%s):\n' "$dst" "$mode" "$([[ $SYSTEM == 1 ]] && echo ", root:$SVC_USER")"
		# A token passed in (--agent-token, --read-token, env, an existing config) is never printed.
		sed -E 's/^((agent_|read_)?token = ")[^<"][^"]*"/\1<hidden>"/; s/^/        | /'
		return
	fi
	tmp=$(mktemp "$(dirname "$dst")/.install.XXXXXX")
	cat >"$tmp"
	chmod "$mode" "$tmp"
	[[ $SYSTEM == 1 ]] && chown "root:$SVC_USER" "$tmp"
	mv -f "$tmp" "$dst"
}

# Copy a unit file, pointing it at --prefix.
install_unit() {
	local src=$1 dst=$2 escaped_prefix
	if [[ $DRY_RUN == 1 ]]; then
		info "+ install $src -> $dst (mode 0644$([[ $PREFIX != /opt/sparkline ]] && echo ", /opt/sparkline -> $PREFIX"))"
		return
	fi
	escaped_prefix=$(printf '%s' "$PREFIX" | sed -e 's/[\\&#]/\\&/g')
	sed "s#/opt/sparkline#$escaped_prefix#g" "$src" >"$dst.tmp"
	chmod 0644 "$dst.tmp"
	mv -f "$dst.tmp" "$dst"
}

# Replace a directory tree atomically enough for a re-run: build NAME.new, then swap.
copy_tree() {
	local src=$1 dst=$2
	shift 2
	rm -rf "$dst.new"
	mkdir -p "$dst.new"
	tar -C "$src" --exclude=__pycache__ --exclude='*.pyc' -cf - "$@" | tar -C "$dst.new" -xf -
	rm -rf "$dst"
	mv "$dst.new" "$dst"
}

# --- checks -------------------------------------------------------------------------------------------
check_platform() {
	say "Checking this machine"
	[[ $(uname -s) == Linux ]] || die "Sparkline runs on Linux only"
	local arch os=""
	arch=$(uname -m)
	case $arch in
	aarch64 | arm64 | x86_64) ;;
	*) warn "untested architecture $arch" ;;
	esac
	# shellcheck disable=SC1091
	[[ -r /etc/os-release ]] && os=$(. /etc/os-release && echo "${PRETTY_NAME:-}")
	info "OS: ${os:-unknown}, kernel $(uname -r), $arch"

	command -v "$PY" >/dev/null || die "python3 not found (Ubuntu: sudo apt install python3)"
	"$PY" -c 'import sys; sys.exit(sys.version_info < (3, 12))' ||
		die "Python 3.12 or newer is required (found $("$PY" -V 2>&1))"
	info "Python: $("$PY" -V 2>&1) ($(command -v "$PY"))"
	if ! command -v uv >/dev/null && ! "$PY" -c 'import ensurepip, venv' 2>/dev/null; then
		die "python3 can't create virtual environments (Ubuntu: sudo apt install python3-venv), or install uv"
	fi

	if [[ $MODE == agent ]]; then
		if command -v nvidia-smi >/dev/null; then
			info "NVIDIA driver: $(nvidia-smi --query-gpu=driver_version --format=csv,noheader 2>/dev/null | head -n1 || echo unknown)"
		else
			warn "nvidia-smi not found: the agent will run, but GPU metrics will show as not reported"
		fi
		command -v ib_write_bw >/dev/null || info "perftest not installed: the RDMA benchmark will be unavailable (sudo apt install perftest)"
		command -v fio >/dev/null || info "fio not installed: the storage benchmark will use its built-in runner (sudo apt install fio)"
	fi
	if [[ $SYSTEM == 1 && $DRY_RUN == 0 ]] && ! command -v systemctl >/dev/null; then
		die "systemd is required (systemctl not found). For the console, deploy/docker-compose.yml is an alternative."
	fi
}

# --- user and groups ----------------------------------------------------------------------------------
# Supplementary groups for device nodes the agent must open but cannot: only those that are not already
# world read/write. On DGX OS /dev/nvidia* and /dev/infiniband/uverbs* are 0666, so this is usually empty.
device_groups() {
	local f mode grp groups=()
	for f in /dev/nvidia* /dev/infiniband/uverbs* /dev/infiniband/rdma_cm; do
		[[ -c $f ]] || continue
		mode=$(stat -c %a "$f")
		[[ ${mode: -1} == 6 || ${mode: -1} == 7 ]] && continue
		grp=$(stat -c %G "$f")
		[[ $grp == root ]] && { warn "$f is $mode root:root: the agent cannot open it"; continue; }
		[[ " ${groups[*]} " == *" $grp "* ]] || groups+=("$grp")
	done
	echo "${groups[*]}"
}

ensure_user() {
	say "Service user"
	if [[ $SYSTEM == 0 ]]; then
		skip "$(why_no_system)" "create system user $SVC_USER"
		return
	fi
	if getent passwd "$SVC_USER" >/dev/null; then
		info "user $SVC_USER exists"
	else
		run useradd --system --user-group --no-create-home --home-dir /nonexistent \
			--shell /usr/sbin/nologin --comment "Sparkline monitoring" "$SVC_USER"
	fi
	[[ $MODE == agent ]] || return 0
	local groups g
	groups=$(device_groups)
	for g in $groups; do
		if id -nG "$SVC_USER" 2>/dev/null | tr ' ' '\n' | grep -qx "$g"; then
			info "$SVC_USER is already in $g"
		else
			run usermod -aG "$g" "$SVC_USER"
		fi
	done
	[[ -n $groups ]] || info "no extra device groups needed (/dev/nvidia* and RDMA devices are world-accessible)"
}

# --- code ---------------------------------------------------------------------------------------------
build_web() {
	[[ -f $REPO/web/dist/index.html ]] && return 0
	say "Building the web app (web/dist is missing)"
	if [[ $DRY_RUN == 1 ]]; then
		info "+ (cd $REPO/web && npm ci && npm run build)"
		return
	fi
	if [[ $IS_ROOT == 1 && -n ${SUDO_USER:-} && $SUDO_USER != root ]]; then
		# Build as the repo's owner (a login shell finds their npm), never as root inside their checkout.
		sudo -u "$SUDO_USER" -H bash -lc 'cd "$1" && npm ci --no-audit --no-fund && npm run build' _ "$REPO/web" ||
			die "web build failed. Build it yourself: cd web && npm ci && npm run build, then re-run."
	elif command -v npm >/dev/null; then
		(cd "$REPO/web" && npm ci --no-audit --no-fund && npm run build) || die "web build failed"
	else
		die "web/dist is missing and npm is not available. Run: cd web && npm ci && npm run build, then re-run."
	fi
	[[ -f $REPO/web/dist/index.html ]] || die "web build did not produce web/dist/index.html"
}

prune_venvs() {
	local venvs_dir=$1 active=$2 kept_prev=0 entry name
	while IFS= read -r entry; do
		name=${entry#* }
		[[ $name == "$active" ]] && continue
		if [[ $kept_prev == 0 ]]; then
			kept_prev=1
			continue
		fi
		rm -rf "${venvs_dir:?}/${name:?}"
	done < <(find "$venvs_dir" -mindepth 1 -maxdepth 1 -printf '%T@ %f\n' 2>/dev/null | sort -rn)
}

install_code() {
	local root
	root=$(p "$PREFIX")
	say "Installing code to $root"
	run mkdir -p "$root"
	run copy_tree "$REPO/server" "$root/server" pyproject.toml requirements.lock sparkline
	if [[ $MODE == console ]]; then
		run copy_tree "$REPO/web" "$root/web" dist
	fi

	local venv venvs_dir rel_id new_venv
	venv=$(p "$VENV")
	venvs_dir="$root/venvs"
	rel_id="$(date -u +%Y%m%dT%H%M%SZ)-$$"
	new_venv="$venvs_dir/$rel_id"
	run mkdir -p "$venvs_dir"
	if [[ $DRY_RUN == 0 ]]; then
		STAGE_NEW_VENV=$new_venv
	fi

	if command -v uv >/dev/null; then
		run env UV_PYTHON_DOWNLOADS=never uv venv --quiet --python "$(command -v "$PY")" "$new_venv"
		# Dependencies only at the pinned, hash-checked versions; then the package itself, built offline.
		run env UV_PYTHON_DOWNLOADS=never uv pip install --quiet --python "$new_venv/bin/python" \
			--require-hashes -r "$root/server/requirements.lock"
		run env UV_PYTHON_DOWNLOADS=never uv pip install --quiet --python "$new_venv/bin/python" \
			--no-deps --no-build-isolation "$root/server"
	else
		run "$PY" -m venv "$new_venv"
		run "$new_venv/bin/pip" install --quiet --disable-pip-version-check --require-hashes -r "$root/server/requirements.lock"
		run "$new_venv/bin/pip" install --quiet --disable-pip-version-check --no-deps --no-build-isolation "$root/server"
	fi
	# Compile now: at runtime /opt is read-only to the service.
	run "$new_venv/bin/python" -m compileall -q "$new_venv/lib"
	if [[ $DRY_RUN == 0 ]]; then
		"$new_venv/bin/sparkline" --version >/dev/null || die "staged sparkline --version check failed"
		"$new_venv/bin/sparkline-agent" --version >/dev/null || die "staged sparkline-agent --version check failed"
		"$new_venv/bin/sparkline-capture" --version >/dev/null || die "staged sparkline-capture --version check failed"
	fi
	if [[ $SYSTEM == 1 ]]; then
		run chown -R root:root "$root"
		run chmod -R u=rwX,go=rX "$root"
	fi
	if [[ -e $venv && ! -L $venv ]]; then
		# Migrate a pre-0.4.0 non-symlink venv directory into venvs/previous before flipping the symlink.
		run rm -rf "$venvs_dir/previous"
		run mv "$venv" "$venvs_dir/previous"
		run ln -sfn "venvs/$rel_id" "$venv"
	else
		run ln -sfn "venvs/$rel_id" "$venv.next"
		run mv -Tf "$venv.next" "$venv"
	fi
	STAGE_NEW_VENV=""
	if [[ $DRY_RUN == 0 ]]; then
		prune_venvs "$venvs_dir" "$rel_id"
	fi
}

# Put the commands on PATH, so `sudo sparkline update` works from any directory.
link_commands() {
	local bin name link
	bin=$(p "$BIN_DIR")
	say "Commands in $bin"
	run mkdir -p "$bin"
	for name in "${COMMANDS[@]}"; do
		link=$bin/$name
		if [[ -e $link && ! -L $link ]]; then
			warn "$link exists and is not a link: left alone"
			continue
		fi
		run ln -sfn "$VENV/bin/$name" "$link"
	done
}

# --- config -------------------------------------------------------------------------------------------
config_dir() {
	local dir
	dir=$(p "$ETC")
	say "Config directory $dir"
	run mkdir -p "$dir"
	if [[ $SYSTEM == 1 ]]; then
		run chown "root:$SVC_USER" "$dir"
		run chmod 0750 "$dir"
	fi
}

write_agent_config() {
	local file token read_token="" read_token_line
	file=$(p "$ETC/agent.toml")
	say "Agent config $file"
	if [[ -f $file ]]; then
		info "kept existing config (never overwritten)"
		CONFIG_KEPT=1
		[[ -z $BIND && -z $PORT ]] || warn "--bind/--port ignored: edit $ETC/agent.toml instead"
		[[ -z $AGENT_TOKEN ]] || warn "--agent-token ignored: $ETC/agent.toml already has a token"
		[[ -z $READ_TOKEN && $GEN_READ_TOKEN == 0 ]] ||
			warn "--read-token/--generate-read-token ignored: edit $ETC/agent.toml instead"
		return
	fi
	if [[ -n $AGENT_TOKEN ]]; then token=$AGENT_TOKEN; elif [[ $DRY_RUN == 1 ]]; then token="<generated>"; else token=$(new_token); fi
	if [[ -n $READ_TOKEN ]]; then
		read_token=$READ_TOKEN
	elif [[ $GEN_READ_TOKEN == 1 ]]; then
		if [[ $DRY_RUN == 1 ]]; then read_token="<generated>"; else read_token=$(new_token); fi
	fi
	if [[ -n $read_token ]]; then
		read_token_line="read_token = \"$read_token\""
	else
		read_token_line='# read_token = ""'
	fi
	local peers_line='# peers = { spark2 = ["10.0.8.2", "10.0.9.2"] }'
	[[ -z $PEERS ]] || peers_line="peers = $(peers_toml "$PEERS")"
	write_file "$file" 0640 <<EOF
# Sparkline agent. Generated by install.sh on $(date -u +%Y-%m-%d). Never overwritten by install.sh.
# Reference: README.md, "Configuration". Restart after editing: sudo systemctl restart sparkline-agent

node_id = "$(hostname -s)"
# "auto" = the private LAN IP of the default route. 0.0.0.0 and public addresses are refused.
bind = "${BIND:-auto}"
port = ${PORT:-9750}
# Shared agent token: the console's agent_token must match it on every node.
token = "$token"
# Optional read-only bearer token (GET /api/v1/info, /snapshot, /history and WS /api/v1/stream only):
$read_token_line
data_dir = "$AGENT_DATA"

# interval_ms = 1000          # 250..5000
# retention_10s_days = 7
# retention_60s_days = 30
# Far ends of the ConnectX-7 rails, so the UI can name the link:
$peers_line
EOF
}

# --peers "spark2=10.0.8.2,spark2=10.0.9.2" -> { spark2 = ["10.0.8.2", "10.0.9.2"] }
peers_toml() {
	"$PY" -c '
import sys
groups = {}
for pair in sys.argv[1].split(","):
    node, ip = pair.split("=", 1)
    groups.setdefault(node, []).append(ip)
items = ", ".join("%s = [%s]" % (n, ", ".join("\"%s\"" % ip for ip in ips)) for n, ips in groups.items())
print("{ " + items + " }")' "$1"
}

# --nodes "a=http://x:9750,b=http://y:9750" -> TOML [[nodes]] blocks.
nodes_toml() {
	local pair id url out="" url_re='^https?://[][A-Za-z0-9.:_-]+(/.*)?$'
	IFS=',' read -r -a pairs <<<"$NODES"
	for pair in "${pairs[@]}"; do
		id=${pair%%=*}
		url=${pair#*=}
		[[ $pair == *=* && $id =~ ^[A-Za-z0-9_.-]{1,64}$ ]] || die "bad --nodes entry '$pair' (want id=http://host:9750)"
		[[ $url =~ $url_re ]] || die "bad URL in --nodes entry '$pair'"
		out+=$'\n[[nodes]]\n'"id = \"$id\""$'\n'"url = \"$url\""$'\n'
	done
	printf '%s' "$out"
}

write_console_config() {
	local file token agent_token nodes local_agent
	file=$(p "$ETC/console.toml")
	say "Console config $file"
	if [[ -f $file ]]; then
		info "kept existing config (never overwritten)"
		CONFIG_KEPT=1
		[[ -z $BIND && -z $PORT && -z $NODES ]] || warn "--bind/--port/--nodes ignored: edit $ETC/console.toml instead"
		return
	fi
	local_agent=$(p "$ETC/agent.toml")
	if [[ -z $NODES ]]; then # install_console has checked that this host has an agent config
		NODES=$(local_node)
		if [[ $NODES == *'<'* ]]; then
			[[ -x $(p "$VENV")/bin/python ]] ||
				die "a dry run can't tell where the agent on this host listens before the code is in $(p "$PREFIX"). To preview, pass --nodes ${NODES%%=*}=http://ADDRESS:PORT"
			die "can't tell where the agent on this host listens (see bind in $local_agent). Pass --nodes ${NODES%%=*}=http://ADDRESS:PORT"
		fi
		info "no --nodes: showing the agent on this host, ${NODES%%=*} at ${NODES#*=}"
	fi
	nodes=$(nodes_toml)
	if [[ -n $AGENT_TOKEN ]]; then
		agent_token=$AGENT_TOKEN
	elif [[ -f $local_agent ]] && agent_token=$(toml_get "$local_agent" token) && [[ -n $agent_token ]]; then
		info "agent_token taken from $ETC/agent.toml on this host"
	elif [[ $DRY_RUN == 1 ]]; then
		agent_token="<generated>"
	else
		agent_token=$(new_token)
		GENERATED_AGENT_TOKEN=1
	fi
	if [[ $DRY_RUN == 1 ]]; then token="<generated>"; else token=$(new_token); fi
	write_file "$file" 0640 <<EOF
# Sparkline console. Generated by install.sh on $(date -u +%Y-%m-%d). Never overwritten by install.sh.
# Reference: README.md, "Configuration". Restart after editing: sudo systemctl restart sparkline

# "auto" = the private LAN IP of the default route. 0.0.0.0 and public addresses are refused.
bind = "${BIND:-auto}"
port = ${PORT:-9700}
# What you type on the sign-in screen.
token = "$token"
# Must equal token in /etc/sparkline/agent.toml on every node.
agent_token = "$agent_token"
data_dir = "$CONSOLE_DATA"
web_dist = "$PREFIX/web/dist"

# [settings]                  # also editable in the app (Settings)
# energy_rate_per_kwh = 0.28
# currency = "£"
# stale_after_s = 5.0
# offline_after_s = 30.0
# regression_pct = 5.0
$nodes
EOF
}

data_dir() {
	local dir
	dir=$(p "$1")
	say "Data directory $dir"
	if [[ $SYSTEM == 1 ]]; then
		run install -d -m 0750 -o "$SVC_USER" -g "$SVC_USER" "$dir"
	else
		run install -d -m 0750 "$dir"
	fi
}

# --- systemd ------------------------------------------------------------------------------------------
install_units() {
	local unit=$1 units
	units=$(p "$UNIT_DIR")
	say "systemd unit $unit"
	run mkdir -p "$units"
	install_unit "$REPO/deploy/systemd/$unit" "$units/$unit"
	[[ $unit == sparkline-agent.service ]] || return 0
	# The root helper that lets the console update this node: the agent leaves a request, the path unit
	# starts the service.
	local helper
	for helper in sparkline-update.service sparkline-update.path; do
		install_unit "$REPO/deploy/systemd/$helper" "$units/$helper"
	done
	local dropin
	dropin=$(p "$DROPIN")
	if [[ $ENABLE_BENCH == 1 ]]; then
		info "benchmarks enabled: docker group and lifted caps via $DROPIN"
		run mkdir -p "$(p "$DROPIN_DIR")"
		install_unit "$REPO/deploy/systemd/sparkline-agent-benchmarks.conf" "$dropin"
	elif [[ -e $dropin ]]; then
		info "benchmarks not requested: removing $DROPIN (agent becomes monitor-only)"
		run rm -f "$dropin"
		run rmdir --ignore-fail-on-non-empty "$(p "$DROPIN_DIR")"
	else
		info "monitor-only (no --enable-benchmarks)"
	fi
	# The root helper behind the Recommendations tab: the agent leaves a request in TUNE_REQUESTS, the path
	# unit starts the service, and the boot unit applies again what a reboot forgets.
	if [[ $ENABLE_TUNE == 1 ]]; then
		info "one-click settings enabled: root helper ${TUNE_UNITS[*]}"
		for helper in "${TUNE_UNITS[@]}"; do
			install_unit "$REPO/deploy/systemd/$helper" "$units/$helper"
		done
		if [[ $SYSTEM == 1 ]]; then
			run install -d -m 0700 -o "$SVC_USER" -g "$SVC_USER" "$(p "$TUNE_REQUESTS")"
		else
			run install -d -m 0700 "$(p "$TUNE_REQUESTS")"
		fi
	elif [[ -e $units/sparkline-tune.path ]]; then
		info "one-click settings not requested: undoing what Sparkline applied and removing its root helper"
		if [[ $SYSTEM == 1 ]]; then
			# A unit already disabled or half removed must not stop the install: the files go below.
			run systemctl disable --quiet --now sparkline-tune.path sparkline-tune-boot.service || true
		fi
		undo_tune
		for helper in "${TUNE_UNITS[@]}"; do
			run rm -f "$units/$helper"
		done
		run rm -rf "$(p "$TUNE_REQUESTS")"
	else
		info "no one-click settings (no --enable-tune)"
	fi
	# This drop-in is the opt-in: it sets SPARKLINE_SERVE=1 for the agent. Nothing is written to agent.toml.
	dropin=$(p "$SERVE_DROPIN")
	if [[ $ENABLE_SERVE == 1 ]]; then
		info "serving enabled: docker group via $SERVE_DROPIN"
		run mkdir -p "$(p "$DROPIN_DIR")"
		install_unit "$REPO/deploy/systemd/sparkline-agent-serving.conf" "$dropin"
	elif [[ -e $dropin ]]; then
		info "serving not requested: removing $SERVE_DROPIN (the agent refuses serve requests)"
		run rm -f "$dropin"
		run rmdir --ignore-fail-on-non-empty "$(p "$DROPIN_DIR")"
	fi
}

# Undo the settings applied from the Recommendations tab while the helper that can undo them is still
# installed. With the boot unit gone, a reboot would drop the two caps without a word.
undo_tune() {
	if [[ $SYSTEM == 0 ]]; then
		skip "$(why_no_system)" "$VENV/bin/sparkline tune undo-all"
		return
	fi
	run "$VENV/bin/sparkline" tune undo-all ||
		warn "a setting Sparkline applied could not be undone (see above): undo it with the commands on the Recommendations tab"
}

start_unit() {
	local unit=$1
	say "Starting $unit"
	if [[ $SYSTEM == 0 ]]; then
		skip "$(why_no_system)" "systemctl daemon-reload, enable and (re)start $unit"
		return
	fi
	run systemctl daemon-reload
	run systemctl enable "$unit"
	run systemctl restart "$unit" # starts it if stopped, picks up new code if running
}

# The URL the service listens on, resolved with the service's own bind logic.
service_url() {
	local file=$1 default_port=$2 bind port host
	bind=$(toml_get "$file" bind)
	port=$(toml_get "$file" port)
	host=$("$(p "$VENV")/bin/python" -c 'import sys
from sparkline.common.netutil import resolve_bind
try:
    print(resolve_bind(sys.argv[1] or "auto"))
except ValueError:
    print("<bind address>")' "$bind" 2>/dev/null || echo "<bind address>")
	[[ $host == *:* ]] && host="[$host]"
	printf 'http://%s:%s' "$host" "${port:-$default_port}"
}

local_node() {
	local file id
	file=$(p "$ETC/agent.toml")
	id=$(toml_get "$file" node_id)
	printf '%s=%s' "${id:-$(hostname -s)}" "$(service_url "$file" 9750)"
}

node_entry() {
	info "    [[nodes]]"
	info "    id = \"${1%%=*}\""
	info "    url = \"${1#*=}\""
}

wait_healthy() {
	local unit=$1 url=$2
	[[ $SYSTEM == 1 && $DRY_RUN == 0 ]] || return 0
	if "$(p "$VENV")/bin/python" - "$url/healthz" <<'PYEOF'; then
import sys, time, urllib.request
for _ in range(30):
    try:
        with urllib.request.urlopen(sys.argv[1], timeout=2) as r:
            if r.status == 200:
                sys.exit(0)
    except OSError:
        pass
    time.sleep(0.5)
sys.exit(1)
PYEOF
		info "$unit is up: $url/healthz answers"
	else
		warn "$unit did not answer on $url/healthz within 15 s. Check: systemctl status $unit; journalctl -u $unit -n 50"
	fi
}

# --- modes --------------------------------------------------------------------------------------------
benchmark_warning() {
	[[ $ENABLE_BENCH == 1 ]] || return 0
	cat >&2 <<'EOF'

  --enable-benchmarks gives the sparkline service user access to the Docker socket (the docker group).
  Docker group membership is equivalent to root on this machine: whoever controls the agent process could
  start a privileged container. The agent itself only runs a fixed set of benchmark containers with
  validated parameters, and its API needs the agent token. It also lifts the agent's CPU and memory caps
  so benchmark payloads aren't throttled.

EOF
	if ! getent group docker >/dev/null; then
		die "--enable-benchmarks needs Docker (no docker group on this machine). Install Docker and the NVIDIA Container Toolkit first."
	fi
	confirm "Give sparkline-agent the docker group and enable benchmarks?"
}

tune_warning() {
	[[ $ENABLE_TUNE == 1 ]] || return 0
	cat >&2 <<'EOF'

  --enable-tune installs a helper that runs as root on this machine. When someone signed in to the console
  presses Apply or Undo on the Recommendations tab, the agent leaves a request and the helper carries it
  out. It can do three things and nothing else: cap the GPU clock (nvidia-smi -lgc 0,2200), cap the
  performance cores at 3000 MHz, and make the machine boot without the desktop. A request carries no
  command and no value. Anyone who can sign in to the console, or who controls the agent process, can
  apply and undo those three settings. The two caps are applied again at every boot until they are undone.

EOF
	confirm "Install the root helper and allow one-click settings?"
}

serving_warning() {
	[[ $ENABLE_SERVE == 1 ]] || return 0
	cat >&2 <<'EOF'

  --enable-serving gives the sparkline service user access to the Docker socket (the docker group).
  Docker group membership is equivalent to root on this machine: whoever controls the agent process could
  start a privileged container. The agent itself only starts the containers a recipe declares in its
  sparkline.toml, in a fixed shape (never privileged, no host path of the recipe's choosing), for the
  GitHub accounts in serve_owners, and its API needs the agent token. A recipe's image runs as root
  inside its container, with host networking and a writable model cache.

EOF
	if ! getent group docker >/dev/null; then
		die "--enable-serving needs Docker (no docker group on this machine). Install Docker and the NVIDIA Container Toolkit first."
	fi
	confirm "Give sparkline-agent the docker group and let the console serve recipes on this node?"
}

install_agent() {
	benchmark_warning
	tune_warning
	serving_warning
	check_platform
	ensure_user
	install_code
	link_commands
	config_dir
	write_agent_config
	data_dir "$AGENT_DATA"
	install_units sparkline-agent.service
	start_unit sparkline-agent.service
	start_unit sparkline-update.path
	if [[ $ENABLE_TUNE == 1 ]]; then
		start_unit sparkline-tune.path
		start_unit sparkline-tune-boot.service # also applies now what is recorded, as it does at boot
	fi

	local file url node
	file=$(p "$ETC/agent.toml")
	echo
	say "sparkline-agent $([[ $CONFIG_KEPT == 1 ]] && echo updated || echo installed)$([[ $DRY_RUN == 1 ]] && echo " (dry run: nothing was changed)")"
	if [[ $DRY_RUN == 1 ]]; then
		[[ $NEXT_STEPS == 0 ]] || dry_run_next
		return 0
	fi
	url=$(service_url "$file" 9750)
	wait_healthy sparkline-agent.service "$url"
	info "Listening on:  $url"
	if [[ $CONFIG_KEPT == 0 && -n $(toml_get "$file" read_token) ]]; then
		token_line "Read token:   " "$file" read_token
	fi
	if [[ $ENABLE_BENCH == 1 ]]; then
		info "Benchmarks:    enabled (docker group, caps lifted)"
	else
		info "Benchmarks:    off (monitor-only). Re-run with the same flags plus --enable-benchmarks to allow them."
	fi
	if [[ $ENABLE_TUNE == 1 ]]; then
		info "Settings:     one-click enabled (root helper sparkline-tune)"
	else
		info "Settings:     commands only. Re-run with the same flags plus --enable-tune to apply recommendations from the console."
	fi
	if [[ $ENABLE_SERVE == 1 ]]; then
		info "Serving:      enabled (docker group)"
	else
		info "Serving:      off. Re-run with --enable-serving to let the console serve recipes here."
	fi
	[[ $CONFIG_KEPT == 0 && $NEXT_STEPS == 1 ]] || return 0
	staged_note
	node=$(local_node)
	echo
	if [[ -f $(p "$ETC/console.toml") ]]; then
		info "Next: make sure the console on this host knows this node. In $(p "$ETC/console.toml"),"
		info "agent_token must equal token in $file, and the nodes must include:"
		node_entry "$node"
		info "If you change it, restart the console: sudo systemctl restart sparkline"
	elif [[ -n $AGENT_TOKEN ]]; then
		# The token was passed in, so this is one more node of a cluster, not the first.
		info "Next: add this node to the console."
		info "  Console not installed yet? Put this pair in its --nodes list:"
		info "    $node"
		info "  Console already running? Add this to $ETC/console.toml on its host, then restart it"
		info "  there (sudo systemctl restart sparkline):"
		node_entry "$node"
	else
		info "Next: install the console on this host. It finds this agent by itself."
		info "  $(self_cmd console)"
		echo
		info "More than one Spark? Install the agent on the others before the console, with this"
		info "node's agent token. Pass it through the environment, because sudo logs command lines:"
		token_line "  Agent token:  " "$file" token
		info "  read -rs SPARKLINE_AGENT_TOKEN && export SPARKLINE_AGENT_TOKEN    # paste it, press Enter"
		info "  sudo --preserve-env=SPARKLINE_AGENT_TOKEN ./install.sh agent"
		info "Each one ends with its id=URL pair. Then install the console here with every pair:"
		info "  $(self_cmd console) --nodes $node,<id>=<URL>"
	fi
}

install_console() {
	if [[ -z $NODES && ! -f $(p "$ETC/console.toml") && ! -f $(p "$ETC/agent.toml") ]]; then
		die "a new console needs nodes to show, and there is no agent on this host (no $(p "$ETC/agent.toml")).
  Install the agent here first:   $(self_cmd agent)
  Or name the agents elsewhere:   $(self_cmd console) --nodes spark1=http://192.168.1.11:9750,spark2=http://192.168.1.12:9750"
	fi
	check_platform
	build_web
	ensure_user
	install_code
	link_commands
	config_dir
	GENERATED_AGENT_TOKEN=0
	write_console_config
	data_dir "$CONSOLE_DATA"
	install_units sparkline.service
	start_unit sparkline.service

	local file url pair pairs id width=0 label="Nodes:" seen cmd
	file=$(p "$ETC/console.toml")
	echo
	say "Sparkline console $([[ $CONFIG_KEPT == 1 ]] && echo updated || echo installed)$([[ $DRY_RUN == 1 ]] && echo " (dry run: nothing was changed)")"
	if [[ $DRY_RUN == 1 ]]; then
		dry_run_next
		return 0
	fi
	url=$(service_url "$file" 9700)
	wait_healthy sparkline.service "$url"
	if [[ $CONFIG_KEPT == 1 ]]; then
		info "Console:        $url"
		info "Sign in:        with the console token, which is unchanged. To read it:"
		info "                sudo grep ^token $file"
		return 0
	fi
	IFS=',' read -r -a pairs <<<"$NODES"
	for pair in "${pairs[@]}"; do
		id=${pair%%=*}
		[[ ${#id} -le $width ]] || width=${#id}
	done
	for pair in "${pairs[@]}"; do
		info "$(printf '%-15s %-*s  %s' "$label" "$width" "${pair%%=*}" "${pair#*=}")"
		label=""
	done
	info "Console:        $url"
	token_line "Console token:  " "$file" token
	staged_note
	if [[ $GENERATED_AGENT_TOKEN == 1 ]]; then
		cmd=$(self_cmd console)
		echo
		info "Before you sign in: the agents refuse this console until they share its agent token."
		info "A new one was generated, because none was passed in or found on this host:"
		token_line "  Agent token:  " "$file" agent_token
		info "On every node, set it as token in $ETC/agent.toml and restart sparkline-agent. Or, if the"
		info "agents already share a token, delete $file and re-run this with theirs:"
		info "  read -rs SPARKLINE_AGENT_TOKEN && export SPARKLINE_AGENT_TOKEN    # paste it, press Enter"
		info "  ${cmd/#sudo /sudo --preserve-env=SPARKLINE_AGENT_TOKEN } --nodes $NODES"
	fi
	echo
	if [[ ${#pairs[@]} == 1 ]]; then seen=${pairs[0]%%=*}; else seen="your ${#pairs[@]} nodes"; fi
	if [[ $TTY_OUT == 1 ]]; then
		info "Next: open this link to sign in. It carries the console token, so keep it private."
		info "  $(signin_link "$url" "$file")"
		info "On another device, open the console address above and type the console token."
	else
		info "Next: open $url and sign in with the console token."
	fi
	info "You should see $seen, live."
}

uninstall() {
	say "Uninstalling Sparkline$([[ $PURGE == 1 ]] && echo " (purge: config, history and benchmark results too)")"
	if [[ $PURGE == 1 ]]; then
		confirm "Delete $ETC (tokens), $AGENT_DATA and $CONSOLE_DATA (all history and benchmark results)?"
	fi
	if [[ $DRY_RUN == 1 || -e $(p "$UNIT_DIR/sparkline-tune.path") ]]; then
		undo_tune
	fi
	local unit
	for unit in "${TUNE_UNITS[@]}" sparkline-update.path sparkline-update.service sparkline-agent.service sparkline.service; do
		if [[ $SYSTEM == 0 ]]; then
			skip "$(why_no_system)" "systemctl disable --now $unit"
		elif [[ $DRY_RUN == 1 ]] || systemctl cat "$unit" >/dev/null 2>&1; then
			run systemctl disable --quiet --now "$unit"
		fi
		run rm -f "$(p "$UNIT_DIR/$unit")"
	done
	# Kept data must not hold a pending request: a later install would start an update at once.
	run rm -f "$(p "$AGENT_DATA/update-request")"
	run rm -rf "$(p "$TUNE_REQUESTS")"
	run rm -rf "$(p "$DROPIN_DIR")"
	[[ $SYSTEM == 1 ]] && run systemctl daemon-reload
	local name link
	for name in "${COMMANDS[@]}"; do
		link=$(p "$BIN_DIR/$name")
		if [[ -L $link && $(readlink "$link") == "$PREFIX"/* ]]; then
			run rm -f "$link"
		fi
	done
	run rm -rf "$(p "$PREFIX")"
	if [[ $PURGE == 0 ]]; then
		info "kept $ETC, $AGENT_DATA, $CONSOLE_DATA and the $SVC_USER user (use --purge to delete them)"
		return
	fi
	run rm -rf "$(p "$ETC")" "$(p "$AGENT_DATA")" "$(p "$CONSOLE_DATA")" "$(p "$TUNE_STATE")"
	if [[ $SYSTEM == 0 ]]; then
		skip "$(why_no_system)" "userdel $SVC_USER"
	elif [[ $DRY_RUN == 1 ]] || getent passwd "$SVC_USER" >/dev/null; then
		run userdel "$SVC_USER"
	fi
}

if [[ $DRY_RUN == 1 ]]; then
	say "Dry run: printing every action, changing nothing"
fi
[[ -n $DESTDIR ]] && say "Staging under $DESTDIR (no users, ownership or systemd)"
case $MODE in
agent) install_agent ;;
console) install_console ;;
uninstall) uninstall ;;
esac
