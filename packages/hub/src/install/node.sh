#!/bin/sh
# BokyBot node installer (D-11), served by your Hub at /install/node.sh with its own
# address filled in. On the device you want your bots to reach:
#
#   curl -fsSL https://your-hub/install/node.sh | sh
#   curl -fsSL https://your-hub/install/node.sh | sh -s -- --name "Steam Deck"
#   curl -fsSL https://your-hub/install/node.sh | sh -s -- --uninstall
#   ... | sh -s -- --hub http://localhost:8080   (on the Hub's own machine)
#
# It installs the node for the user who runs it, with that user's rights: no root needed,
# and what your bots do on this device they do as you. It downloads the node from the Hub,
# checks it, joins the Hub (you approve it in the browser where you're signed in), and keeps
# it running as a systemd user service (Linux) or LaunchAgent (macOS).
set -eu

HUB='__BOKY_HUB__'
GITHUB_RELEASE_BASE='__BOKY_GITHUB_RELEASE_BASE__'

say() { printf '%s\n' "$*"; }
die() { printf 'bokybot: %s\n' "$*" >&2; exit 1; }
# The Hub only hands out an https address (or a loopback one), and an https download may not
# be redirected to plain http.
fetch() {
  case "$1" in
    https://*) curl -fsSL --proto '=https' --proto-redir '=https' --max-filesize 268435456 "$1" -o "$2" ;;
    *) curl -fsSL --max-filesize 268435456 "$1" -o "$2" ;;
  esac
}

is_sha256() {
  case "$1" in
    *[!0-9a-fA-F]*) return 1 ;;
  esac
  [ "${#1}" -eq 64 ]
}

to_lower() {
  if command -v tr >/dev/null 2>&1; then
    printf '%s' "$1" | tr 'A-F' 'a-f'
  else
    printf '%s' "$1"
  fi
}

is_safe_github_release_base() {
  case "$1" in
    https://github.com/*/*/releases/download/*)
      rest="${1#https://github.com/}"
      owner="${rest%%/*}"; rest="${rest#*/}"
      repo="${rest%%/*}"; rest="${rest#*/}"
      case "$rest" in
        releases/download/*) tag="${rest#releases/download/}" ;;
        *) return 1 ;;
      esac
      [ -n "$owner" ] && [ -n "$repo" ] && [ -n "$tag" ] || return 1
      case "$owner/$repo/$tag" in
        *..* | *[!A-Za-z0-9./_-]*) return 1 ;;
      esac
      case "$tag" in
        */* | .) return 1 ;;
      esac
      return 0
      ;;
    *) return 1 ;;
  esac
}

is_allowed_github_redirect() {
  case "$1" in
    https://github.com/* | https://objects.githubusercontent.com/* | https://release-assets.githubusercontent.com/*)
      case "$1" in
        *..* | *@*) return 1 ;;
        *) return 0 ;;
      esac
      ;;
    *) return 1 ;;
  esac
}

# Downloads a GitHub Release asset with manual redirect validation so every hop stays on
# HTTPS and GitHub's official release CDN hosts.
fetch_github_asset() {
  cur="$1"
  dest="$2"
  hops=0
  while [ "$hops" -le 5 ]; do
    is_allowed_github_redirect "$cur" || return 1
    rm -f "$dest"
    meta=$(curl -sS --proto '=https' --proto-redir '=https' --max-redirs 0 --max-filesize 268435456 \
      -w '%{http_code} %{redirect_url}' -o "$dest" "$cur" 2>/dev/null) || return 1
    code="${meta%% *}"
    redir="${meta#* }"
    case "$code" in
      200) return 0 ;;
      301 | 302 | 303 | 307 | 308)
        [ -n "$redir" ] || return 1
        cur="$redir"
        hops=$((hops + 1))
        ;;
      *) return 1 ;;
    esac
  done
  return 1
}

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | cut -d' ' -f1
  else
    return 1
  fi
}

xml_escape() {
  printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' -e 's/"/\&quot;/g' -e "s/'/\&apos;/g"
}

# Everything runs from main, called on the last line: if the download is cut short, the shell
# reads a function that never closes and runs none of it, instead of half the steps.
main() {
  NAME=""
  UNINSTALL=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --name) [ $# -ge 2 ] || { echo "bokybot: --name needs a value" >&2; exit 2; }; NAME="$2"; shift 2 ;;
      # Another address for the same Hub, e.g. http://localhost:8080 on the Hub's own machine.
      --hub) [ $# -ge 2 ] || { echo "bokybot: --hub needs a value" >&2; exit 2; }; HUB="$2"; shift 2 ;;
      --uninstall) UNINSTALL=1; shift ;;
      *) echo "bokybot: unknown option: $1" >&2; exit 2 ;;
    esac
  done

  OS="$(uname -s)"
  case "$OS" in
    Linux)
      TARGET_OS=linux
      BIN_DIR="$HOME/.local/bin"
      BIN="$BIN_DIR/bokybot-node"
      UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
      UNIT="$UNIT_DIR/bokybot-node.service"
      ;;
    Darwin)
      TARGET_OS=darwin
      BIN_DIR="$HOME/Library/Application Support/BokyBot/bin"
      BIN="$BIN_DIR/bokybot-node"
      PLIST_DIR="$HOME/Library/LaunchAgents"
      PLIST="$PLIST_DIR/bot.boky.node.plist"
      LOG_DIR="$HOME/Library/Logs/BokyBot"
      ;;
    *)
      die "this installer is for Linux and macOS only (got $OS)"
      ;;
  esac
  NODE_HOME="${BOKY_NODE_HOME:-${XDG_CONFIG_HOME:-$HOME/.config}/bokybot-node}"

  if [ -n "$UNINSTALL" ]; then
    if [ "$TARGET_OS" = darwin ]; then
      launchctl bootout "gui/$(id -u)" "$PLIST" 2>/dev/null || true
      rm -f "$PLIST" "$BIN"
    else
      systemctl --user disable --now bokybot-node.service 2>/dev/null || true
      rm -f "$UNIT" "$BIN"
      systemctl --user daemon-reload 2>/dev/null || true
    fi
    say "Removed the BokyBot node. Its key is still in $NODE_HOME: delete that folder too to"
    say "forget this device, and revoke it on the Hub's Devices page."
    exit 0
  fi

  # INV-18: plain http only to this machine, as the Hub itself only hands out.
  case "$HUB" in
    https://* | http://localhost:* | http://127.0.0.1:* | "http://[::1]:"*) ;;
    *) die "--hub must be an https:// address, or http://localhost:<port> on the Hub's machine" ;;
  esac
  case "$HUB" in *[!A-Za-z0-9.:/\[\]-]*) die "--hub: that address has characters it can't have" ;; esac
  case "$(uname -m)" in
    x86_64 | amd64) ARCH=x64 ;;
    aarch64 | arm64) ARCH=arm64 ;;
    *) die "no node build for this CPU ($(uname -m))" ;;
  esac
  command -v curl >/dev/null 2>&1 || die "curl is needed"
  if ! command -v sha256sum >/dev/null 2>&1 && ! command -v shasum >/dev/null 2>&1; then
    die "sha256sum or shasum is needed"
  fi
  if [ "$TARGET_OS" = darwin ]; then
    command -v launchctl >/dev/null 2>&1 || die "launchctl is needed to keep the node running"
  else
    command -v systemctl >/dev/null 2>&1 || die "systemd is needed to keep the node running"
    systemctl --user show-environment >/dev/null 2>&1 ||
      die "no systemd user session: run this as yourself in a normal login (not with sudo)"
  fi

  TMP=$(mktemp -d)
  trap 'rm -rf "$TMP"' EXIT INT TERM

  TARGET_NAME="bokybot-node-$TARGET_OS-$ARCH"
  fetch "$HUB/install/$TARGET_NAME.sha256" "$TMP/sum" ||
    die "the checksum download failed: is $HUB reachable from here?"
  want=$(to_lower "$(cut -d' ' -f1 "$TMP/sum")")
  is_sha256 "$want" || die "the checksum from $HUB is invalid"

  downloaded=""
  if [ -n "$GITHUB_RELEASE_BASE" ] && is_safe_github_release_base "$GITHUB_RELEASE_BASE" && command -v gzip >/dev/null 2>&1; then
    say "Downloading the BokyBot node ($TARGET_OS-$ARCH) from GitHub Releases"
    if fetch_github_asset "$GITHUB_RELEASE_BASE/$TARGET_NAME.gz" "$TMP/bokybot-node.gz" 2>/dev/null &&
       gzip -dc "$TMP/bokybot-node.gz" > "$TMP/bokybot-node" 2>/dev/null; then
      rm -f "$TMP/bokybot-node.gz"
      got=$(to_lower "$(sha256_file "$TMP/bokybot-node")")
      if [ "$want" = "$got" ]; then
        downloaded=1
      else
        say "GitHub Release checksum did not match Hub pin; falling back to Hub cache..."
        rm -f "$TMP/bokybot-node"
      fi
    else
      rm -f "$TMP/bokybot-node.gz" "$TMP/bokybot-node"
      say "GitHub Releases unreachable; falling back to $HUB..."
    fi
  fi

  if [ -z "$downloaded" ]; then
    say "Downloading the BokyBot node ($TARGET_OS-$ARCH) from $HUB"
    fetch "$HUB/install/$TARGET_NAME" "$TMP/bokybot-node" ||
      die "the download failed: is $HUB reachable from here?"
    got=$(to_lower "$(sha256_file "$TMP/bokybot-node")")
    [ "$want" = "$got" ] || die "the download is damaged (checksum mismatch); try again"
  fi

  mkdir -p "$BIN_DIR"
  chmod 0755 "$TMP/bokybot-node"
  # A rename, so a running node keeps its old file until it restarts below.
  mv -f "$TMP/bokybot-node" "$BIN"

  if [ -f "$NODE_HOME/device.json" ]; then
    say "This device already joined a Hub; keeping its key."
  else
    say ""
    say "Joining the Hub: open the link below and sign in."
    if [ -n "$NAME" ]; then
      BOKY_NODE_HOME="$NODE_HOME" "$BIN" login --hub "$HUB" --name "$NAME"
    else
      BOKY_NODE_HOME="$NODE_HOME" "$BIN" login --hub "$HUB"
    fi
  fi

  if [ "$TARGET_OS" = darwin ]; then
    mkdir -p "$PLIST_DIR" "$LOG_DIR"
    PLIST_BIN=$(xml_escape "$BIN")
    PLIST_HUB=$(xml_escape "$HUB")
    PLIST_NODE_HOME=$(xml_escape "$NODE_HOME")
    PLIST_OUT=$(xml_escape "$LOG_DIR/node.out.log")
    PLIST_ERR=$(xml_escape "$LOG_DIR/node.err.log")
    cat >"$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>bot.boky.node</string>
  <key>ProgramArguments</key>
  <array>
    <string>$PLIST_BIN</string>
    <string>--hub</string>
    <string>$PLIST_HUB</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>BOKY_NODE_HOME</key>
    <string>$PLIST_NODE_HOME</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>$PLIST_OUT</string>
  <key>StandardErrorPath</key>
  <string>$PLIST_ERR</string>
</dict>
</plist>
EOF
    UID_NUM=$(id -u)
    launchctl bootout "gui/$UID_NUM" "$PLIST" 2>/dev/null || true
    launchctl bootstrap "gui/$UID_NUM" "$PLIST"

    say ""
    say "Done. The node runs as $(id -un) and starts when you log in."
    say "  status:    launchctl print gui/$UID_NUM/bot.boky.node"
    say "  logs:      tail -f \"$LOG_DIR/node.out.log\" \"$LOG_DIR/node.err.log\""
    say "  uninstall: curl -fsSL $HUB/install/node-macos.sh | sh -s -- --uninstall"
  else
    mkdir -p "$UNIT_DIR"
    cat >"$UNIT" <<EOF
[Unit]
Description=BokyBot node
Documentation=$HUB

[Service]
ExecStart="$BIN" --hub $HUB
Environment="BOKY_NODE_HOME=$NODE_HOME"
Restart=on-failure
RestartSec=5
# 1: the Hub refused this device (revoked); 2: a usage error. Restarting won't help.
RestartPreventExitStatus=1 2

[Install]
WantedBy=default.target
EOF

    systemctl --user daemon-reload
    systemctl --user enable bokybot-node.service >/dev/null
    systemctl --user try-restart bokybot-gui-helper.service 2>/dev/null || true
    systemctl --user restart bokybot-node.service

    # Keeps the user's services running when nobody is logged in (a laptop at the login screen,
    # a Steam Deck in game mode). Allowed for yourself on most distributions; a warning if not.
    if ! loginctl enable-linger "$(id -un)" 2>/dev/null; then
      say "Note: couldn't keep the node running while you're logged out. To allow it, run:"
      say "  sudo loginctl enable-linger $(id -un)"
    fi

    say ""
    say "Done. The node runs as $(id -un) and starts with this computer."
    say "  status:    systemctl --user status bokybot-node"
    say "  logs:      journalctl --user -u bokybot-node -f"
    say "To let your bots see and use this desktop: bokybot-node gui-setup"
    say "  uninstall: curl -fsSL $HUB/install/node.sh | sh -s -- --uninstall"
  fi
}

main "$@"
