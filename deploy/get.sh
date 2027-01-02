#!/bin/sh
# BokyBot Hub one-line installer (D-10b). On a fresh Linux VM or server:
#
#   curl -fsSL https://bot.bokyapps.lol | sh
#   curl -fsSL https://bot.bokyapps.lol | sh -s -- --network local --yes   (options go to install.sh)
#
# Read it before you run it: curl -fsSL https://bot.bokyapps.lol | less
#
# It downloads one pinned BokyBot release, checks that the project's release key signed it (D-12,
# SEC-26, INV-22) before anything from it runs, unpacks it into /opt/bokybot and runs
# deploy/install.sh from there with your options. A download that fails, a signature that does
# not verify, or an archive that does not match its signed checksum stops it: nothing is
# unpacked or run. Needs curl, tar and openssl 3.0 or newer (pkeyutl -rawin, for Ed25519); a
# current Debian (12+), Ubuntu (22.04+) or Fedora has all three.
set -eu

# The pinned release, and the project key it must be signed with (deploy/release-key.pub). Both
# are filled in when a release is published (scripts/release.ts); while either is empty this
# script refuses to run.
VERSION="v0.10.0.0"
RELEASE_KEY=""
RELEASES="https://github.com/BokyApps/BokyBot/releases/download"
DIR="${BOKY_HUB_DIR:-/opt/bokybot}"

say() { printf '%s\n' "$*"; }
die() { printf 'bokybot: %s\n' "$*" >&2; exit 1; }
# https only, redirects too; capped, since the host is not trusted: the signature is what counts.
fetch() {
  curl -fsSL --proto '=https' --proto-redir '=https' --max-filesize "$2" \
    "$RELEASES/$VERSION/$1" -o "$T/$1" || die "could not download $1"
}

# The whole script is one function, called on the last line: `curl | sh` runs nothing from a
# download cut short, and nothing below can read the rest of the script from stdin.
main() {
  [ -n "$VERSION" ] && [ -n "$RELEASE_KEY" ] ||
    die "no release is pinned in this installer yet; install from a checkout instead (deploy/README.md)"
  # packages/protocol/src/signing.ts: a raw 32-byte Ed25519 key, base64url.
  case "$RELEASE_KEY" in *[!A-Za-z0-9_-]*) die "the pinned release key is not an Ed25519 key" ;; esac
  [ "${#RELEASE_KEY}" -eq 43 ] || die "the pinned release key is not an Ed25519 key"
  [ "$(uname -s)" = Linux ] || die "the Hub installer is for Linux"
  for _c in curl openssl tar; do
    command -v "$_c" >/dev/null 2>&1 || die "$_c is needed"
  done
  # OpenSSL 1.1.1's pkeyutl has no -rawin, so it can't check an Ed25519 signature: say so up front
  # rather than refuse a genuine release as unsigned. LibreSSL lacks it too.
  case "$(openssl version 2>/dev/null)" in
    "OpenSSL "[3-9].* | "OpenSSL "[1-9][0-9]*) : ;;
    *) die "openssl 3.0 or newer is needed (to check the release's Ed25519 signature)" ;;
  esac
  SUDO=""
  if [ "$(id -u)" -ne 0 ]; then
    command -v sudo >/dev/null 2>&1 || die "run it as root, or install sudo"
    SUDO=sudo
  fi

  T=$(mktemp -d)
  trap 'rm -rf "$T"' EXIT
  trap 'exit 1' INT TERM HUP

  say "Downloading BokyBot $VERSION"
  fetch SIGNED-RELEASE.json 1048576
  # The shape of a signed release is a contract with scripts/release.ts (renderSignedRelease):
  # two-space indent, the manifest on one line as the exact bytes it signed (so they are
  # checked as they are, never re-encoded), and canonical JSON's key order, so "version" is
  # the last key and "installer" names "filename" before "sha256". Anything else fails closed
  # below, and tests/security/installer-bootstrap.test.ts runs this script against a release
  # signed here, so a change to that shape breaks that test rather than a machine.
  SIG=$(sed -n 's/^  "signature": "\([A-Za-z0-9_-]\{86\}\)",$/\1/p' "$T/SIGNED-RELEASE.json")
  M=$(sed -n 's/^  "manifest": \({.*}\)$/\1/p' "$T/SIGNED-RELEASE.json")
  [ -n "$SIG" ] && [ -n "$M" ] || die "the signed release does not parse: refusing it"
  printf '%s' "$M" >"$T/manifest"
  # An Ed25519 public key is this fixed 12-byte DER prefix (16 base64 characters) and the raw key.
  printf '%s\n' "-----BEGIN PUBLIC KEY-----" \
    "MCowBQYDK2VwAyEA$(printf '%s' "$RELEASE_KEY" | tr '_-' '/+')=" \
    "-----END PUBLIC KEY-----" >"$T/key.pem"
  printf '%s==' "$(printf '%s' "$SIG" | tr '_-' '/+')" | openssl base64 -d -A >"$T/sig" ||
    die "the signature is malformed: refusing the release"
  openssl pkeyutl -verify -pubin -inkey "$T/key.pem" -rawin -in "$T/manifest" \
    -sigfile "$T/sig" >/dev/null 2>&1 ||
    die "the release is not signed by the project key: refusing it (INV-22)"

  # Signed by the project from here on. Still: only the pinned version, so an older signed
  # release served in its place is refused too. Canonical JSON sorts keys, so version is last.
  case "$M" in *',"version":"'"$VERSION"'"}') : ;; *) die "the signed release is not $VERSION: refusing it" ;; esac
  NAME=$(printf '%s' "$M" | sed -n 's/.*"installer":{"filename":"\([A-Za-z0-9._-]*\)","sha256":"[0-9a-f]\{64\}"}.*/\1/p')
  SUM=$(printf '%s' "$M" | sed -n 's/.*"installer":{"filename":"[A-Za-z0-9._-]*","sha256":"\([0-9a-f]\{64\}\)"}.*/\1/p')
  [ -n "$NAME" ] && [ -n "$SUM" ] || die "the signed release names no installer archive"
  fetch "$NAME" 67108864
  GOT=$(openssl dgst -sha256 -r "$T/$NAME" | cut -d' ' -f1)
  [ "$GOT" = "$SUM" ] || die "the installer archive does not match its signed checksum: refusing it"

  say "Release $VERSION is signed by the project key. Unpacking it into $DIR"
  $SUDO mkdir -p "$DIR"
  $SUDO tar -xzf "$T/$NAME" -C "$DIR" --no-same-owner
  [ -f "$DIR/deploy/install.sh" ] || die "the release has no deploy/install.sh"
  # install.sh asks its questions on the terminal, never on stdin (that is this script's pipe).
  $SUDO sh "$DIR/deploy/install.sh" "$@" </dev/null
}

main "$@"
