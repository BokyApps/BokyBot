#!/bin/sh
# BokyBot Hub installer (D-10). On the machine that will run your Hub (a VM or a server):
#
#   git clone https://github.com/BokyApps/BokyBot.git
#   less BokyBot/deploy/install.sh          # read what you are about to run as root
#   sudo sh BokyBot/deploy/install.sh
#
# It installs Docker if it's missing, asks how your devices will reach the Hub, starts it,
# prints the address to set it up at, and adds this machine as a device. It keeps
# your settings (deploy/.env) and your data (Docker volumes) when you run it again.
#
# Options (it asks for anything you leave out):
#   --network tailscale|caddy|cloudflare|local
#       tailscale   your devices reach it on your tailnet (needs a Tailscale auth key)
#       caddy       your own domain, with automatic HTTPS (DNS and ports 80/443 to here)
#       cloudflare  a Cloudflare Tunnel to your domain (needs a tunnel token)
#       local       this machine only
#   --domain <name>      the public name, for caddy and cloudflare
#   --hostname <name>    the machine name on your tailnet (default: bokybot)
#   --yes                install Docker, and add this machine as a device, without asking
#   --inspect            print the steps and downloads this run would make, change nothing, and
#                        exit. It is the script describing itself: to inspect the script, read it
#   Without a terminal (a script, cloud-init) give --network and --domain as options: the
#   Tailscale key and tunnel token are only ever read from a terminal, never from options.
#   --no-node            don't add this machine as a device
#   --rootless-docker    also give this machine's node a rootless Docker daemon of its own, so
#                        Project Mode's sandbox can run here (D-14). Opt-in. Refused while the
#                        node's user is in the docker group or can reach the Hub's socket, data,
#                        settings or this checkout (INV-25)
#
# Updating (SEC-26). Without the options below, a run builds the Hub from this checkout. With
# them, the Hub runs the project's signed releases instead (deploy/README.md):
#   --update             install the newest signed release, if it is newer than this one
#   --release-url <url>  where the releases are (https; the folder holding SIGNED-RELEASE.json).
#                        Remembered, as is the choice: once a signed release is installed, a
#                        plain re-run updates from releases too
#   --from-checkout      build from this checkout once more, even though releases are installed
#   --auto-update on|off check for a newer signed release once a day (a systemd timer)
#   --ui-updates on|off  enable 1-click updates from the BokyBot web UI (no Docker socket)
# A release is verified against the key pinned in deploy/release-key.pub before anything from
# it runs, and refused if it is older than the installed one. With no key pinned, it refuses.
set -eu

NETWORK=""
DOMAIN=""
TS_NAME=""
YES=""
NODE=1
ROOTLESS=""
INSPECT=""
UPDATE=""
RELEASE_URL=""
FROM_CHECKOUT=""
AUTO=""
UI_UPDATES=""
UNATTENDED=""
while [ $# -gt 0 ]; do
  case "$1" in
    --network | --domain | --hostname | --release-url | --auto-update | --ui-updates)
      [ $# -ge 2 ] || { echo "bokybot: $1 needs a value" >&2; exit 2; }
      case "$1" in
        --network) NETWORK="$2" ;;
        --domain) DOMAIN="$2" ;;
        --hostname) TS_NAME="$2" ;;
        --release-url) RELEASE_URL="$2" ;;
        --auto-update) AUTO="$2" ;;
        --ui-updates) UI_UPDATES="$2" ;;
      esac
      shift 2 ;;
    --yes) YES=1; shift ;;
    --no-node) NODE=""; shift ;;
    --rootless-docker) ROOTLESS=1; shift ;;
    --inspect) INSPECT=1; shift ;;
    --update) UPDATE=1; shift ;;
    --from-checkout) FROM_CHECKOUT=1; shift ;;
    # The daily timer's run: nobody is watching, so it also checks who can change this checkout.
    --unattended) UNATTENDED=1; UPDATE=1; shift ;;
    *) echo "bokybot: unknown option: $1" >&2; exit 2 ;;
  esac
done
case "$AUTO" in "" | on | off) : ;; *) echo "bokybot: --auto-update is on or off" >&2; exit 2 ;; esac
case "$UI_UPDATES" in "" | on | off) : ;; *) echo "bokybot: --ui-updates is on or off" >&2; exit 2 ;; esac
# BOKY_UPDATE_URL (the SEC-26 draft's name) still means "update from here".
[ -z "${BOKY_UPDATE_URL:-}" ] || { RELEASE_URL="${RELEASE_URL:-$BOKY_UPDATE_URL}"; UPDATE=1; }
[ -z "$UPDATE" ] || [ -z "$FROM_CHECKOUT" ] || { echo "bokybot: choose --update or --from-checkout" >&2; exit 2; }
# Refused up front, before anything changes: the rootless daemon is the node's, so no node means
# there is nothing to give it to.
[ -z "$ROOTLESS" ] || [ -n "$NODE" ] || { echo "bokybot: --rootless-docker needs this machine as a device; drop --no-node" >&2; exit 2; }

say() { printf '%s\n' "$*"; }
die() { printf 'bokybot: %s\n' "$*" >&2; exit 1; }
# Poll the Hub's health endpoint on the host port. Returns non-zero (without exiting) if it
# never answers, so a caller can decide to roll back rather than die straight away.
wait_health() {
  _i=0
  while [ "$_i" -le 90 ]; do
    curl -fsS "http://127.0.0.1:$1/healthz" >/dev/null 2>&1 && return 0
    _i=$((_i + 1))
    if [ "$_i" -le 15 ]; then
      sleep 1
    else
      sleep 2
    fi
  done
  return 1
}
# Questions go to the terminal even when the script itself came through a pipe.
has_tty() { { : </dev/tty; } 2>/dev/null; }
ask() {
  has_tty || die "no terminal to ask: $1 (pass it as an option; see the top of this script)"
  printf '%s ' "$1" >/dev/tty
  read -r REPLY </dev/tty || REPLY=""
}
ask_secret() {
  has_tty || die "no terminal to ask: $1"
  printf '%s ' "$1" >/dev/tty
  stty -echo </dev/tty 2>/dev/null || true
  read -r REPLY </dev/tty || REPLY=""
  stty echo </dev/tty 2>/dev/null || true
  printf '\n' >/dev/tty
}
# A value written into .env: one line, no quotes or `$`, so compose reads it as written.
plain() {
  case "$1" in
    *[!A-Za-z0-9._:/@+=-]* | "") return 1 ;;
  esac
}

HERE=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
[ -f "$HERE/docker-compose.yml" ] ||
  die "run this from a checkout of the repository: git clone https://github.com/BokyApps/BokyBot.git"
cd "$HERE"

# Where the installer keeps what it knows about signed releases: the installed version (the
# floor a downgrade is refused below) and the release URL. Root's, outside the checkout, so
# re-cloning keeps the floor. BOKY_STATE_DIR and BOKY_SYSTEMD_DIR only move these files.
STATE_DIR="${BOKY_STATE_DIR:-/var/lib/bokybot}"
SYSTEMD_DIR="${BOKY_SYSTEMD_DIR:-/etc/systemd/system}"
# The project's release public key (D-12, scripts/release.ts). Not committed until the first signed release.
KEY_FILE="$HERE/release-key.pub"

# ── Inspect (SEC-26, T9.01) ─────────────────────────────────────────────────────
# `--inspect` is a dry run: it prints the plan and the downloads and changes nothing. It is the
# script talking about itself, so it is no check on a swapped script — reading the file is
# (the header above). It only runs from a checkout, like everything else here.
if [ -n "$INSPECT" ]; then
  say "BokyBot Hub installer — inspect only. Nothing will be installed or changed."
  say "This is the script describing itself. To check the script, read it before you run it:"
  say "  less $HERE/install.sh"
  say ""
  say "A first install would, in order:"
  say "  1. install Docker with Docker's own script, https://get.docker.com, if"
  say "     'docker compose' is not already available;"
  say "  2. write your settings to $HERE/.env (private, mode 600): the Hub token, your"
  say "     network choice, and any Tailscale auth key or Cloudflare tunnel token you type;"
  say "  3. build the Hub image from $HERE/Dockerfile and start it with 'docker compose up';"
  say "  4. wait for the Hub's /healthz, then print its address to set it up at;"
  say "  5. add this machine as a device (unless --no-node)."
  say ""
  say "Network downloads:"
  # The base images this build pulls, read straight from the Dockerfile's FROM lines (T9.01).
  say "  - the base images this build pulls:"
  sed -n 's/^FROM /      /p' "$HERE/Dockerfile"
  say "  - Docker's own install script, https://get.docker.com, if Docker is missing. Read it first:"
  say "      curl -fsSL https://get.docker.com | less"
  say ""
  say "With --update (or once a signed release is installed), instead of steps 3-5 it would:"
  say "  - download SIGNED-RELEASE.json from the release URL (https only);"
  say "  - verify it against the key in $KEY_FILE, using the Bun in the Hub image already on"
  say "    this machine (no network, read-only), and refuse it if it is unsigned, signed by"
  say "    another key, or older than the installed release;"
  say "  - pull the Hub image by the digest it signs (never by tag), restart the Hub, and put"
  say "    the previous image back if the new one does not become healthy."
  exit 0
fi

# The checks `--inspect` is allowed to skip, because it only reads.
[ "$(uname -s)" = Linux ] || die "the Hub installer is for Linux"
[ "$(id -u)" -eq 0 ] || die "run it with sudo: sudo sh $0"

# ── Who can change what root runs (SEC-26) ──────────────────────────────────────
# The update timer runs this script as root with nobody watching. Whoever can edit deploy/ — or
# rename a directory on the way to it — would get root at the next run, and a node on this
# machine acting as that user is exactly who the threat model worries about (INV-25, T8.05).
# So unattended runs need every directory from / down, and everything in deploy/, to be root's
# and writable by root alone. A sticky directory (like /tmp) is fine on the way: nobody else
# can rename root's entries in it. Sets BAD to the first path that fails.
root_only() {
  BAD=$(find "$HERE" \( ! -user 0 -o -perm /022 \) -print -quit 2>/dev/null) || BAD="$HERE"
  [ -z "$BAD" ] || return 1
  _d="$HERE"
  while [ "$_d" != / ]; do
    _d=$(dirname -- "$_d")
    _s=$(stat -c '%u %a' -- "$_d" 2>/dev/null) || { BAD="$_d"; return 1; }
    [ "${_s%% *}" = 0 ] || { BAD="$_d"; return 1; }
    case "${_s#* }" in
      [1357]???) : ;;
      *[2367]? | *[2367]) BAD="$_d"; return 1 ;;
    esac
  done
}
root_only_or_die() {
  root_only && return 0
  REPO=$(dirname -- "$HERE")
  die "$1, so root must own $BAD and be the only one able to write it. For example: sudo chown -R root:root $REPO && sudo chmod -R go-w $REPO"
}

# A release URL: https, and nothing a shell, a unit file or curl could read as more than a URL.
release_url() {
  _u="${RELEASE_URL:-}"
  [ -n "$_u" ] || _u=$(cat "$STATE_DIR/release-url" 2>/dev/null || true)
  [ -n "$_u" ] || die "no release URL: pass --release-url https://... (it is remembered)"
  case "$_u" in https://*) : ;; *) die "the release URL must start with https://" ;; esac
  case "$_u" in *[!A-Za-z0-9._~:/@%+=-]*) die "the release URL has characters it can't have" ;; esac
  printf '%s' "${_u%/}"
}

# Helper: locate the Hub container's persistent `/data` mountpoint on host without mounting docker.sock.
resolve_hub_data_dir() {
  if [ -n "${BOKY_DATA_VOLUME_DIR:-}" ] && [ -d "${BOKY_DATA_VOLUME_DIR}" ]; then
    printf '%s' "${BOKY_DATA_VOLUME_DIR%/}"
    return 0
  fi
  if command -v docker >/dev/null 2>&1; then
    _cid=$(docker compose -f "$HERE/docker-compose.yml" ps -q hub 2>/dev/null || true)
    if [ -n "$_cid" ]; then
      _src=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Source}}{{end}}{{end}}' "$_cid" 2>/dev/null || true)
      if [ -n "$_src" ] && [ -d "$_src" ]; then
        printf '%s' "${_src%/}"
        return 0
      fi
    fi
    _vol=$(docker volume ls --format '{{.Name}}' 2>/dev/null | grep -E '(^|_)hub[-_]?data$' | head -n 1 || true)
    if [ -n "$_vol" ]; then
      _mp=$(docker volume inspect "$_vol" --format '{{.Mountpoint}}' 2>/dev/null || true)
      if [ -n "$_mp" ] && [ -d "$_mp" ]; then
        printf '%s' "${_mp%/}"
        return 0
      fi
    fi
  fi
  return 1
}

install_ui_updater_units() {
  _vol="$1"
  umask 022
  cat >"$SYSTEMD_DIR/bokybot-apply-update.service" <<EOF
# Written by $HERE/install.sh --ui-updates on.
[Unit]
Description=BokyBot Hub: apply verified in-app update request
Wants=network-online.target
After=network-online.target docker.service

[Service]
Type=oneshot
ExecStart=/bin/bash $HERE/update-agent.sh --mode docker-compose --deploy-dir $HERE --data-dir $_vol --once
EOF
  cat >"$SYSTEMD_DIR/bokybot-apply-update.path" <<EOF
# Written by $HERE/install.sh --ui-updates on.
[Unit]
Description=BokyBot Hub: watch for in-app update requests

[Path]
PathExists=$_vol/updates/request.json

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload && systemctl enable --now bokybot-apply-update.path ||
    die "could not start the UI update watcher; see 'systemctl status bokybot-apply-update.path'"
  if [ -x "$HERE/update-agent.sh" ] || [ -f "$HERE/update-agent.sh" ]; then
    /bin/bash "$HERE/update-agent.sh" --mode docker-compose --deploy-dir "$HERE" --data-dir "$_vol" --init ||
      die "failed to initialize UI updater metadata in $_vol/updates/host.json"
  fi
}

# ── Automatic updates (SEC-26) ──────────────────────────────────────────────────
# A daily systemd timer that runs the same verified path as `--update`: nothing about a timed
# update is trusted more than a manual one. Writes two unit files and exits.
if [ -n "$AUTO" ]; then
  if [ "$AUTO" = off ]; then
    systemctl disable --now bokybot-update.timer >/dev/null 2>&1 || true
    rm -f "$SYSTEMD_DIR/bokybot-update.timer" "$SYSTEMD_DIR/bokybot-update.service"
    systemctl daemon-reload >/dev/null 2>&1 || true
    say "Automatic updates are off."
    exit 0
  fi
  [ -s "$KEY_FILE" ] ||
    die "no release key is pinned in $KEY_FILE yet (D-12), so there is nothing to verify updates against"
  URL=$(release_url)
  # The path goes into ExecStart as written; systemd would split it on a space.
  case "$HERE" in *[!A-Za-z0-9._/-]*) die "automatic updates need a checkout path of letters, digits and . _ / -" ;; esac
  root_only_or_die "automatic updates run this installer as root with nobody watching"
  mkdir -p "$STATE_DIR"
  printf '%s\n' "$URL" >"$STATE_DIR/release-url"
  umask 022
  cat >"$SYSTEMD_DIR/bokybot-update.service" <<EOF
# Written by $HERE/install.sh --auto-update on (SEC-26).
[Unit]
Description=BokyBot Hub: install the newest signed release
Wants=network-online.target
After=network-online.target docker.service

[Service]
Type=oneshot
ExecStart=/bin/sh $HERE/install.sh --unattended
EOF
  cat >"$SYSTEMD_DIR/bokybot-update.timer" <<EOF
# Written by $HERE/install.sh --auto-update on (SEC-26).
[Unit]
Description=BokyBot Hub: check for a newer signed release every day

[Timer]
OnCalendar=daily
RandomizedDelaySec=1h
Persistent=true

[Install]
WantedBy=timers.target
EOF
  systemctl daemon-reload && systemctl enable --now bokybot-update.timer ||
    die "could not start the update timer; see 'systemctl status bokybot-update.timer'"
  if [ -s "$HERE/update-agent.sh" ] && _ui_vol=$(resolve_hub_data_dir); then
    install_ui_updater_units "$_ui_vol"
  fi
  say "Automatic updates are on: once a day this Hub installs a newer signed release from $URL."
  say "See them with: systemctl list-timers bokybot-update.timer; journalctl -u bokybot-update"
  exit 0
fi

# ── In-app UI updates (--ui-updates on|off) ────────────────────────────────────
if [ -n "$UI_UPDATES" ]; then
  if [ "$UI_UPDATES" = off ]; then
    systemctl disable --now bokybot-apply-update.path >/dev/null 2>&1 || true
    rm -f "$SYSTEMD_DIR/bokybot-apply-update.path" "$SYSTEMD_DIR/bokybot-apply-update.service"
    systemctl daemon-reload >/dev/null 2>&1 || true
    say "In-app UI updates are off."
    exit 0
  fi
  [ -s "$HERE/update-agent.sh" ] || die "missing $HERE/update-agent.sh"
  case "$HERE" in *[!A-Za-z0-9._/-]*) die "in-app updates need a checkout path of letters, digits and . _ / -" ;; esac
  root_only_or_die "in-app updates run the host updater as root"
  _ui_vol=$(resolve_hub_data_dir) ||
    die "could not locate the Hub data volume yet; start the Hub once first or set BOKY_DATA_VOLUME_DIR"
  case "$_ui_vol" in *[!A-Za-z0-9._/-]*) die "data volume path has unsupported characters" ;; esac
  install_ui_updater_units "$_ui_vol"
  say "In-app 1-click updates are enabled (watching $_ui_vol/updates/request.json without exposing Docker)."
  exit 0
fi

# Once a signed release is installed, a plain re-run keeps to releases: rebuilding from the
# checkout would quietly replace the verified image with whatever this checkout holds.
if [ -z "$UPDATE" ] && [ -z "$FROM_CHECKOUT" ] && [ -s "$STATE_DIR/release-version" ]; then
  say "This Hub runs signed releases: checking for a newer one (--from-checkout builds this checkout instead)."
  UPDATE=1
fi

# ── Docker ──────────────────────────────────────────────────────────────────────
if ! docker compose version >/dev/null 2>&1; then
  if [ -z "$YES" ]; then
    ask "Docker (with Compose) isn't installed. Install it now with Docker's script from get.docker.com? [Y/n]"
    case "$REPLY" in [Nn]*) die "the Hub runs in Docker; install it and run this again" ;; esac
  fi
  command -v curl >/dev/null 2>&1 || die "curl is needed to install Docker"
  # Docker's own convenience script: fine for a personal server; it isn't meant for
  # upgrading an existing install (https://docs.docker.com/engine/install/debian/).
  # A fresh private directory, not a fixed /tmp path another user could have planted.
  DL=$(mktemp -d)
  curl -fsSL --proto '=https' https://get.docker.com -o "$DL/get-docker.sh"
  DEBIAN_FRONTEND=noninteractive sh "$DL/get-docker.sh"
  rm -rf "$DL"
  systemctl enable --now docker >/dev/null 2>&1 || true
  docker compose version >/dev/null 2>&1 || die "Docker was installed but 'docker compose' doesn't work"
fi

# The host port compose publishes the Hub on (docker-compose.yml, BOKY_HOST_PORT). Read here,
# before the settings, so the update path can wait on the same health endpoint.
PORT=$( (sed -n 's/^BOKY_HOST_PORT=//p' .env 2>/dev/null || true) | tail -n 1)
PORT="${PORT:-${BOKY_HOST_PORT:-8080}}"
case "$PORT" in *[!0-9]* | "") die "BOKY_HOST_PORT must be a port number" ;; esac

# ── Update from a signed release (SEC-26, INV-22, T9.04) ────────────────────────
# D-12's release is a manifest signed with the project's Ed25519 key: the version, and the
# Hub image as a repository plus the digest it was pushed with. The order matters: the
# signature and the version are checked before anything is pulled, the image is pulled by that
# digest (Docker checks every byte against it, so a registry or mirror can't swap it), and only
# then does compose restart the Hub — never building, never pulling by tag.
if [ -n "$UPDATE" ]; then
  [ -f .env ] ||
    die "there is no Hub here to update yet: run the installer without --update first"
  [ -z "$UNATTENDED" ] || root_only_or_die "this unattended update runs as root"
  URL=$(release_url)
  [ -s "$KEY_FILE" ] ||
    die "no release key is pinned in $KEY_FILE yet (D-12): refusing to update (INV-22)"
  # The verifier's files are bind-mounted by path; `-v` would misread a ':' or ','.
  case "$HERE" in *[!A-Za-z0-9._/-]*) die "updates need a checkout path of letters, digits and . _ / -" ;; esac
  command -v curl >/dev/null 2>&1 || die "curl is needed to update"
  # The compose service's image name. The verified image must end up under it or compose keeps
  # running whatever was there before; and without it there is nothing to roll back to.
  HUB_IMAGE=$(docker compose config --images hub 2>/dev/null) ||
    die "could not read the Hub image name from the compose file: refusing to update"
  HUB_IMAGE=$(printf '%s\n' "$HUB_IMAGE" | head -n 1)
  [ -n "$HUB_IMAGE" ] ||
    die "could not read the Hub image name from the compose file: refusing to update"
  # The image running now: what a failed update goes back to, and the Bun the check runs on.
  OLD_IMAGE_ID=$(docker image inspect --format '{{.Id}}' "$HUB_IMAGE" 2>/dev/null) ||
    die "there is no Hub image here to update from: run the installer without --update first"
  INSTALLED=$(cat "$STATE_DIR/release-version" 2>/dev/null || true)
  UTMP=$(mktemp -d)
  trap 'rm -rf "$UTMP"' EXIT INT TERM
  say "Fetching the signed release from $URL"
  # https only, redirects too. The host is still not trusted: the signature is what counts.
  curl -fsSL --proto '=https' --proto-redir '=https' --max-filesize 1048576 \
    "$URL/SIGNED-RELEASE.json" -o "$UTMP/SIGNED-RELEASE.json" ||
    die "the signed release could not be downloaded"
  chmod 644 "$UTMP/SIGNED-RELEASE.json"
  # deploy/verify-release.ts on the Bun inside the Hub image this host already runs: the host
  # needs no Bun of its own, the check gets no network and can write nothing, and it trusts no
  # more than this host already does. It prints "<version> <repository>@sha256:<digest>".
  RC=0
  docker run --rm --pull never --network none --read-only --cap-drop ALL \
    --security-opt no-new-privileges:true --tmpfs /tmp:size=16m \
    -e BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 \
    -v "$HERE/verify-release.ts:/verify/verify-release.ts:ro" \
    -v "$KEY_FILE:/verify/release-key.pub:ro" \
    -v "$UTMP/SIGNED-RELEASE.json:/verify/SIGNED-RELEASE.json:ro" \
    --entrypoint bun "$OLD_IMAGE_ID" /verify/verify-release.ts \
    --key /verify/release-key.pub --file /verify/SIGNED-RELEASE.json \
    --installed "$INSTALLED" >"$UTMP/verified" || RC=$?
  case "$RC" in
    0) : ;;
    3) say "The Hub is already on the newest signed release, $INSTALLED."; exit 0 ;;
    *) die "the release did not verify: refusing to update (INV-22)" ;;
  esac
  read -r VERSION IMAGE <"$UTMP/verified" || die "the release check printed nothing"
  case "$IMAGE" in *@sha256:*) : ;; *) die "the release check printed no image digest" ;; esac
  say "Release $VERSION is signed by the project key. Pulling its Hub image by digest."
  docker pull "$IMAGE" >/dev/null || die "the Hub image of $VERSION could not be pulled"
  docker tag "$IMAGE" "$HUB_IMAGE" || die "could not tag the verified image as $HUB_IMAGE"
  docker compose up -d --no-build --pull never
  if ! wait_health "$PORT"; then
    say "The Hub did not become healthy; rolling back to the previous image."
    docker tag "$OLD_IMAGE_ID" "$HUB_IMAGE" &&
      docker compose up -d --no-build --pull never && wait_health "$PORT" ||
      die "the previous image did not come back; see 'docker compose logs hub'"
    die "the update to $VERSION failed; the Hub is back on the previous image"
  fi
  # Recorded only once the new Hub answers: the floor for the next downgrade check.
  mkdir -p "$STATE_DIR"
  printf '%s\n' "$VERSION" >"$STATE_DIR/release-version"
  printf '%s\n' "$URL" >"$STATE_DIR/release-url"
  say "Updated to $VERSION. Your data and settings are unchanged."
  exit 0
fi

# ── Settings (deploy/.env) ──────────────────────────────────────────────────────
if [ -f .env ]; then
  say "Keeping the settings in $HERE/.env."
  chmod 600 .env
  # shellcheck disable=SC1091
  NETWORK=$(sed -n 's/^BOKY_NETWORK=//p' .env)
  ORIGIN=$(sed -n 's/^BOKY_ALLOWED_ORIGINS=//p' .env | cut -d, -f1)
  # Settings written before this was known (an update from an older install.sh).
  if [ "$NETWORK" != local ] && ! grep -q '^BOKY_TRUSTED_PROXY_HOPS=' .env; then
    say "BOKY_TRUSTED_PROXY_HOPS=1" >>.env
  fi
else
  if [ -z "$NETWORK" ]; then
    say ""
    say "How will your devices reach the Hub?"
    say "  1) Tailscale: on your tailnet only (recommended; needs a Tailscale auth key)"
    say "  2) My own domain, with Caddy and automatic HTTPS (DNS and ports 80/443 to here)"
    say "  3) A Cloudflare Tunnel to my domain (needs a tunnel token)"
    say "  4) This machine only, for trying it out"
    ask "Choose 1-4 [1]:"
    case "${REPLY:-1}" in
      1) NETWORK=tailscale ;;
      2) NETWORK=caddy ;;
      3) NETWORK=cloudflare ;;
      4) NETWORK=local ;;
      *) die "choose 1, 2, 3 or 4" ;;
    esac
  fi
  RANDOM_HEX=$(od -An -tx1 -N32 /dev/urandom | tr -d ' \n')
  EXTRA=""
  case "$NETWORK" in
    tailscale)
      [ -n "$TS_NAME" ] || { ask "Name on your tailnet [bokybot]:"; TS_NAME="${REPLY:-bokybot}"; }
      case "$TS_NAME" in *[!A-Za-z0-9-]* | "" | -*) die "the tailnet name may only use letters, digits and -" ;; esac
      say "A one-off auth key is best (not reusable): it's only used to join once."
      ask_secret "Tailscale auth key (input hidden):"
      plain "$REPLY" || die "that doesn't look like a Tailscale auth key"
      EXTRA="TS_AUTHKEY=$REPLY
TS_HOSTNAME=$TS_NAME"
      ORIGIN="" ;; # known once it has joined the tailnet, below
    caddy | cloudflare)
      [ -n "$DOMAIN" ] || { ask "The Hub's public name (like hub.example.com):"; DOMAIN="$REPLY"; }
      case "$DOMAIN" in *[!A-Za-z0-9.-]* | "" | .* | *..*) die "not a domain name: $DOMAIN" ;; esac
      ORIGIN="https://$DOMAIN"
      if [ "$NETWORK" = caddy ]; then
        EXTRA="BOKY_DOMAIN=$DOMAIN"
      else
        ask_secret "Cloudflare tunnel token (input hidden):"
        plain "$REPLY" || die "that doesn't look like a tunnel token"
        EXTRA="TUNNEL_TOKEN=$REPLY"
      fi ;;
    local) ORIGIN="http://localhost:$PORT" ;;
    *) die "--network must be tailscale, caddy, cloudflare or local" ;;
  esac
  FILES="docker-compose.yml"
  [ "$NETWORK" = local ] || FILES="docker-compose.yml:compose.$NETWORK.yml"
  umask 077
  {
    say "# Written by install.sh (D-10). Secrets: keep this file private (mode 600)."
    say "BOKY_NETWORK=$NETWORK"
    say "COMPOSE_FILE=$FILES"
    say "BOKY_TOKEN=$RANDOM_HEX"
    [ -z "$ORIGIN" ] || say "BOKY_ALLOWED_ORIGINS=$ORIGIN"
    # Behind the proxy every request comes from it: count the client's address instead
    # (docker-compose.yml explains). Nothing in front in local mode, so nothing to trust.
    [ "$NETWORK" = local ] || say "BOKY_TRUSTED_PROXY_HOPS=1"
    [ -z "$EXTRA" ] || say "$EXTRA"
  } >.env
  umask 022
fi

# ── Start ───────────────────────────────────────────────────────────────────────
# Fast path: on a clean GitHub checkout (unless --from-checkout or BOKY_PREBUILT_IMAGE=0),
# try pulling the commit-pinned GHCR image and verifying its BOKY_COMMIT + preflight label.
# Falls back transparently to a BuildKit local source build if unavailable.
try_prebuilt_checkout_image() {
  [ -z "$FROM_CHECKOUT" ] || return 1
  [ "${BOKY_PREBUILT_IMAGE:-1}" != "0" ] || return 1
  command -v git >/dev/null 2>&1 || return 1
  _repo_root=$(dirname -- "$HERE")
  _commit=$(git -C "$_repo_root" rev-parse HEAD 2>/dev/null || true)
  case "$_commit" in
    [0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]*) : ;;
    *) return 1 ;;
  esac
  # If the checkout has local tracked edits, build from source so those edits take effect.
  git -C "$_repo_root" diff --quiet HEAD -- 2>/dev/null || return 1

  _img_repo="${BOKY_PREBUILT_IMAGE_REPO:-}"
  if [ -z "$_img_repo" ]; then
    _origin=$(git -C "$_repo_root" remote get-url origin 2>/dev/null || true)
    _slug=$(printf '%s' "$_origin" | sed -nE 's#^https://github\.com/([A-Za-z0-9._-]+/[A-Za-z0-9._-]+)(\.git)?/?$#\1#p' | tr '[:upper:]' '[:lower:]')
    [ -n "$_slug" ] || return 1
    _img_repo="ghcr.io/$_slug"
  fi
  case "$_img_repo" in
    *[!a-z0-9._/-]* | "") return 1 ;;
  esac

  _hub_image=$(docker compose config --images hub 2>/dev/null | head -n 1 || true)
  [ -n "$_hub_image" ] || return 1
  _ref="${_img_repo}:sha-${_commit}"

  say "Checking for prebuilt Hub image (${_ref})..."
  if command -v timeout >/dev/null 2>&1; then
    timeout 180 docker pull "$_ref" >/dev/null 2>&1 || return 1
  else
    docker pull "$_ref" >/dev/null 2>&1 || return 1
  fi

  _pulled_commit=$(docker image inspect "$_ref" --format '{{range .Config.Env}}{{println .}}{{end}}' 2>/dev/null | sed -n 's/^BOKY_COMMIT=//p' | tail -n 1 | tr -d '\r[:space:]' || true)
  [ "$_pulled_commit" = "$_commit" ] || return 1
  _preflight=$(docker image inspect "$_ref" --format '{{index .Config.Labels "org.bokybot.preflight"}}' 2>/dev/null | tr -d '\r[:space:]' || true)
  [ "$_preflight" = "1" ] || return 1

  docker tag "$_ref" "$_hub_image" >/dev/null 2>&1 || return 1
  say "Prebuilt Hub image verified. Starting the Hub..."
  docker compose up -d --no-build --pull never
}

say ""
if ! try_prebuilt_checkout_image; then
  say "Building and starting the Hub..."
  DOCKER_BUILDKIT=1 COMPOSE_DOCKER_CLI_BUILD=1 docker compose up -d --build
fi

wait_health "$PORT" || die "the Hub didn't come up: see 'docker compose logs hub' in $HERE"

if [ "$NETWORK" = tailscale ] && [ -z "${ORIGIN:-}" ]; then
  say "Waiting for the Hub to join your tailnet..."
  i=0
  NAME=""
  while [ -z "$NAME" ]; do
    i=$((i + 1))
    [ "$i" -le 60 ] || die "it didn't join your tailnet: see 'docker compose logs tailscale'"
    sleep 2
    # Self comes first in the status, so the first DNSName is this machine's.
    NAME=$(docker compose exec -T tailscale tailscale status --json 2>/dev/null |
      sed -n 's/.*"DNSName": *"\([^"]*\)\.".*/\1/p' | head -n 1)
  done
  ORIGIN="https://$NAME"
  say "BOKY_ALLOWED_ORIGINS=$ORIGIN" >>.env
  # The Hub must know its own address: start it again with it.
  docker compose up -d
  until curl -fsS "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1; do sleep 2; done
fi

say ""
say "Your Hub: $ORIGIN"
# W-01: no claim code. Whoever opens an unclaimed Hub first becomes its admin.
if [ "$(curl -fsS "http://127.0.0.1:$PORT/api/setup/state" 2>/dev/null)" = '{"state":"open"}' ]; then
  say "Open it in a browser now and create your admin account. The first visitor to an"
  say "unclaimed Hub becomes its admin, so keep it private until you have set it up."
fi

# ── Rootless Docker for this machine's node (D-14) ──────────────────────────────
# Project Mode's sandbox (N-11) runs on the Hub's own host only where the node has a Docker of
# its own. The `docker` group or the Hub's socket would make the node root here, and root reaches
# /data, the vault key and deploy/.env (INV-25, T8.05). So the node's user gets a rootless daemon
# (deploy/rootless-docker.sh), and only once the kernel says that user can't reach the Hub.

# The INV-25 floor, checked as the node's user with `test -r/-w` and `find -writable`, so groups,
# ACLs and parent directories all count, not just permission bits. Sets BAD to what it can reach.
node_isolated() {
  case " $(id -nG "$1" 2>/dev/null) " in
    *" docker "*)
      BAD="$1 is in the docker group, which is root on this machine (sudo gpasswd -d $1 docker)"
      return 1 ;;
  esac
  _sock=$(docker context inspect --format '{{.Endpoints.docker.Host}}' 2>/dev/null) || _sock=""
  case "$_sock" in
    unix:///*) _sock=${_sock#unix://} ;;
    *) BAD="can't tell where the Hub's Docker socket is"; return 1 ;;
  esac
  _cid=$(docker compose ps -q hub 2>/dev/null | head -n 1) || _cid=""
  _data=""
  [ -z "$_cid" ] || _data=$(docker inspect --format \
    '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Source}}{{end}}{{end}}' "$_cid" 2>/dev/null) || _data=""
  [ -n "$_data" ] || { BAD="can't find the Hub's /data volume to check"; return 1; }
  # A sticky directory on the way (like /tmp) is fine: nobody else can rename its entries.
  BAD=$(sudo -u "$1" sh -c '
    { [ -r "$1" ] || [ -w "$1" ]; } && { echo "the Hub Docker socket $1"; exit 0; }
    { [ -r "$2" ] || [ -x "$2" ]; } && { echo "the Hub data and vault key in $2"; exit 0; }
    [ -r "$3/.env" ] && { echo "the Hub settings in $3/.env"; exit 0; }
    w=$(find "$3" -writable -print -quit 2>/dev/null)
    [ -z "$w" ] || { echo "the compose directory: it can write $w"; exit 0; }
    d=$3
    while [ "$d" != / ]; do
      d=$(dirname "$d")
      if [ -w "$d" ] && [ ! -k "$d" ]; then echo "the compose directory: it can write $d"; exit 0; fi
    done
    exit 0' sh "$_sock" "$_data" "$HERE") || { BAD="the check as $1 did not run"; return 1; }
  [ -z "$BAD" ] || { BAD="$1 can reach $BAD"; return 1; }
}

rootless_docker() {
  _uid=$(id -u "$1")
  _home=$(getent passwd "$1" | cut -d: -f6)
  [ -n "$_home" ] || die "can't find the home directory of $1"
  node_isolated "$1" ||
    die "not setting up rootless Docker: $BAD. The node on this machine must not reach the Hub (INV-25, deploy/README.md); fix that and run this again"
  say ""
  say "Setting up rootless Docker for $1: a daemon of its own, never the docker group..."
  sudo -u "$1" env HOME="$_home" XDG_RUNTIME_DIR="/run/user/$_uid" \
    DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$_uid/bus" sh "$HERE/rootless-docker.sh" ||
    die "rootless Docker didn't finish for $1 (see above). Fix it, then run: sudo -u $1 sh $HERE/rootless-docker.sh"
  # What the node will actually use: its own socket, nothing inherited.
  grep -qx "Environment=\"DOCKER_HOST=unix:///run/user/$_uid/docker.sock\"" \
    "$_home/.config/systemd/user/bokybot-node.service.d/10-rootless-docker.conf" 2>/dev/null ||
    die "the node's service is not pointed at its own rootless Docker socket"
  say "Rootless Docker is ready: $1's node uses unix:///run/user/$_uid/docker.sock."
}

# ── This machine as a device ────────────────────────────────────────────────────
if [ -n "$NODE" ]; then
  USER_NAME="${SUDO_USER:-}"
  if [ -z "$USER_NAME" ] || [ "$USER_NAME" = root ]; then
    say "To let your bots use this machine too, run this as the user they should act as:"
    say "  curl -fsSL http://localhost:$PORT/install/node.sh | sh -s -- --hub http://localhost:$PORT"
    [ -z "$ROOTLESS" ] ||
      die "rootless Docker is set up for the node's own user, so run this with sudo from that user, not as root"
  else
    say ""
    if [ -z "$YES" ]; then
      ask "Create your admin account in your browser first. Then press Enter to add this machine as a device for $USER_NAME (or type 'skip'):"
    else
      REPLY=""
    fi
    if [ "$REPLY" != skip ]; then
      # The node joins through localhost, so the link it prints says localhost too: from
      # another computer, the same page is on the Hub's own address.
      [ "$NETWORK" = local ] ||
        say "To approve it from another computer, open $ORIGIN/device and enter the codes shown below."
      uid=$(id -u "$USER_NAME")
      # Through localhost: this machine reaches the Hub directly, whatever the network choice.
      sudo -u "$USER_NAME" env XDG_RUNTIME_DIR="/run/user/$uid" \
        DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" \
        sh -c "curl -fsSL http://localhost:$PORT/install/node.sh | sh -s -- --hub http://localhost:$PORT --name \"\$(hostname) (Hub)\"" ||
        say "Adding this machine didn't finish. Run it again later as $USER_NAME:
  curl -fsSL http://localhost:$PORT/install/node.sh | sh -s -- --hub http://localhost:$PORT"
      if [ -z "$ROOTLESS" ] && [ -z "$YES" ] && has_tty; then
        ask "Also give $USER_NAME a rootless Docker daemon of its own, so Project Mode's sandbox can run on this machine? [y/N]"
        case "$REPLY" in [Yy]*) ROOTLESS=1 ;; esac
      fi
      [ -z "$ROOTLESS" ] || rootless_docker "$USER_NAME"
    elif [ -n "$ROOTLESS" ]; then
      die "rootless Docker is for this machine's node, and you skipped adding it: run this again and add it"
    fi
  fi
fi

say ""
say "Add your other devices (laptop, Steam Deck, ...) by running this on each, as yourself:"
say "  curl -fsSL $ORIGIN/install/node.sh | sh"
say "Update the Hub later by running this installer again: sudo sh $HERE/install.sh"
say "  (that rebuilds this checkout; to run the project's signed releases instead, see"
say "  'Updating from a signed release' in $HERE/README.md)"
