#!/bin/sh
# I-02: the scripted fresh-VM run. Run it on a machine with multipass, from the checkout you
# want tested:
#
#   sh tests/e2e/fresh-vm/run.sh
#
# Nobody edits a config file by hand. The VM gets the committed source (`git archive HEAD`, so
# uncommitted changes and ignored files such as deploy/.env stay behind) by `multipass
# transfer`. The repository is private, so the VM can't clone it anonymously, and a mount isn't
# attached until cloud-init has finished (user-data.yaml). Swap this for the published one-liner
# when D-10b lands.
#
# `--network local` is the only mode a throwaway VM can prove without a Tailscale key, a domain
# or a Cloudflare tunnel. It binds the Hub to the VM's 127.0.0.1 (deploy/docker-compose.yml), so
# the stopwatch run reaches it through a port-forward (`ssh -L 8080:localhost:8080`) to claim it
# and scan the QR. `--no-node`: under `multipass exec … sudo`, SUDO_USER is set, and install.sh
# would then wait on a node approval that nobody can give before the claim. After the claim,
# the stopwatch adds this machine as the default (non-root) user:
#   curl -fsSL http://localhost:8080/install/node.sh | sh -s -- --hub http://localhost:8080
set -eu

ROOT=$(git rev-parse --show-toplevel)
# Not /tmp: the multipass snap can only read non-hidden files in your home directory.
SRC=$(mktemp -d "$HOME/bokybot-i02.XXXXXX")
trap 'rm -rf "$SRC"' EXIT
git -C "$ROOT" archive --format=tar -o "$SRC/bokybot-src.tar" HEAD

multipass launch --name i02 --cloud-init "$ROOT/tests/e2e/fresh-vm/user-data.yaml"
multipass exec i02 -- cloud-init status --wait --long

multipass transfer "$SRC/bokybot-src.tar" i02:/tmp/bokybot-src.tar
multipass exec i02 -- sudo mkdir -p /opt/bokybot
# The archive holds only tracked files already. The excludes have no `./` prefix, so they match
# at any depth (deploy/.env too): a settings file can hold a Tailscale key or a tunnel token,
# and install.sh would keep it and read NETWORK from it instead of `--network local`.
multipass exec i02 -- sudo tar -C /opt/bokybot --exclude=.env "--exclude=.env.*" \
  --exclude=.claude --exclude=.buntmp --exclude=.buninstall --exclude=.proof \
  -xf /tmp/bokybot-src.tar
multipass exec i02 -- sudo sh /opt/bokybot/deploy/install.sh --network local --yes --no-node
