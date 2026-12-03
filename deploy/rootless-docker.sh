#!/bin/sh
# D-14: a rootless Docker daemon for the Hub host's node, run by the node's own user.
#
#   sudo -u <node user> sh deploy/rootless-docker.sh
#
# deploy/install.sh --rootless-docker runs it, after checking that the user can't reach the Hub's
# socket, data, settings or checkout (INV-25). It gives the user a Docker daemon of its own at
# unix:///run/user/<uid>/docker.sock, so N-11's sandbox works on the Hub's own host (H-72's
# default) without the user ever joining the `docker` group, and points the node's systemd user
# service at that socket with a drop-in. Idempotent: run it again to repair.
set -eu

say() { printf '%s\n' "$*"; }
die() { printf 'bokybot: %s\n' "$*" >&2; exit 1; }

U=$(id -un)
UID_N=$(id -u)
[ "$UID_N" -ne 0 ] || die "run this as the node's user, not as root (deploy/install.sh does)"

# `systemctl --user` and the setuptool both need the user's own manager. sudo strips both, and a
# repair run from another shell may not have them: they always have these values for this user.
export XDG_RUNTIME_DIR="/run/user/$UID_N"
export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"

# What Docker's rootless mode needs, checked here so a missing piece is named in our words rather
# than failing halfway through Docker's tool. The setuptool checks the same things for real; these
# only make the message clear. BOKY_SUBUID_FILE/BOKY_SUBGID_FILE move the files for tests.
command -v dockerd-rootless-setuptool.sh >/dev/null 2>&1 ||
  die "rootless Docker needs Docker's rootless extras: sudo apt-get install docker-ce-rootless-extras"
command -v newuidmap >/dev/null 2>&1 && command -v newgidmap >/dev/null 2>&1 ||
  die "rootless Docker needs newuidmap and newgidmap: sudo apt-get install uidmap"
for f in "${BOKY_SUBUID_FILE:-/etc/subuid}" "${BOKY_SUBGID_FILE:-/etc/subgid}"; do
  { grep -q "^$U:" "$f" || grep -q "^$UID_N:" "$f"; } 2>/dev/null ||
    die "rootless Docker needs a range for $U in $f: sudo usermod --add-subuids 100000-165535 --add-subgids 100000-165535 $U"
done

SOCK="unix:///run/user/$UID_N/docker.sock"

# The daemon and its socket are this user's own. The setuptool never touches the host's system
# daemon at /var/run/docker.sock.
dockerd-rootless-setuptool.sh install ||
  die "rootless Docker didn't install for $U (see above; its user manager must be running: sudo loginctl enable-linger $U)"

# The node runs as a systemd *user* service and reads no shell profile, so the socket goes into
# the service's environment through a drop-in: node.sh's own unit stays untouched and survives
# node updates. Only the socket path, never a Hub secret. The home comes from getent, never the
# inherited $HOME, which whoever ran this controls.
HOME_DIR=$(getent passwd "$U" | cut -d: -f6)
[ -n "$HOME_DIR" ] || die "cannot find the home directory for $U"
DROP_IN_DIR="$HOME_DIR/.config/systemd/user/bokybot-node.service.d"
mkdir -p "$DROP_IN_DIR"
cat >"$DROP_IN_DIR/10-rootless-docker.conf" <<EOF
# Written by deploy/rootless-docker.sh (D-14). The node's sandbox must talk to this user's own
# rootless daemon, never the Hub host's system socket or the docker group (INV-25).
[Service]
Environment="DOCKER_HOST=$SOCK"
EOF

# Restart only a service that exists; a restart that fails is not swallowed.
if [ -f "$HOME_DIR/.config/systemd/user/bokybot-node.service" ]; then
  systemctl --user daemon-reload
  systemctl --user restart bokybot-node.service
else
  say "The node service is not installed yet; it reads DOCKER_HOST when it starts."
fi

say "Rootless Docker is ready for $U. The node's sandbox uses $SOCK (never the docker group)."
