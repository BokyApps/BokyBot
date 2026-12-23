# Installing BokyBot

## 1. The Hub (on your VM or server)

```sh
git clone https://github.com/BokyApps/BokyBot.git
sudo sh BokyBot/deploy/install.sh
```

Clone with `git` and run the script from the checkout — `install.sh` needs the compose files beside it, so a
bare `curl …/install.sh | sh` does not work. Or use the one-liner below once a signed release is out.

It installs Docker if it's missing, then asks how your devices will reach the Hub:

| Choice | You need | Your Hub's address |
|---|---|---|
| **Tailscale** (recommended) | A Tailscale auth key, and HTTPS turned on for your tailnet | `https://bokybot.<your-tailnet>.ts.net`, reachable from your own Tailscale devices only |
| **Your domain + Caddy** | A domain pointed at this machine, ports 80 and 443 open | `https://<your-domain>` |
| **Cloudflare Tunnel** | A tunnel token, and a public hostname for it whose service URL is `http://hub:8080` | `https://<your-hostname>` |
| **This machine only** | Nothing | `http://localhost:8080` |

It then starts the Hub and prints its address. Open the address and create your admin account: there is no
claim code, and **the first visitor to an unclaimed Hub becomes its admin, so keep a new Hub private
(loopback, VPN or an auth proxy) until you have set it up.** Tailscale and "this machine only" are private
already; with your own domain or a Cloudflare Tunnel, open the address yourself right after the install.
Finally it adds the Hub's own machine as a device, if you want it to.

Your settings are in `deploy/.env` (private: it holds the Hub token and your network keys). Run the installer
again to update; it keeps your settings and your data. That rebuilds the Hub from your checkout, so `git pull`
first. To run the project's signed releases instead, see [below](#updating-from-a-signed-release-sec-26).

### The one-liner (D-10b)

```sh
curl -fsSL https://bot.bokyapps.lol | sh                       # asks what it needs
curl -fsSL https://bot.bokyapps.lol | sh -s -- --network local --yes   # options go to install.sh
```

The domain serves [`get.sh`](get.sh) (read it first: `curl -fsSL https://bot.bokyapps.lol | less`). It pins
one release and the project's release key, and before anything from the release runs it:

1. downloads that release's `SIGNED-RELEASE.json` (https only) and checks its Ed25519 signature against the
   pinned key with `openssl` (D-12's signature; `SIGNED-RELEASE.json` keeps the signed bytes on one line so a
   fresh machine needs no JSON parser);
2. refuses it unless the signed version is the pinned one, so an older signed release can't be served in its
   place;
3. downloads the installer archive the manifest names (`bokybot-<version>.tar.gz`, a `git archive` of the
   tag) and refuses it unless its SHA-256 is the signed one;
4. only then unpacks it into `/opt/bokybot` (`BOKY_HUB_DIR` moves it) and runs `deploy/install.sh` from there
   as root (with `sudo` if you aren't), passing your options on.

Any failure stops it with nothing unpacked or run. It needs `curl`, `tar` and `openssl` 3.0 or newer (1.1.1 can't
check an Ed25519 signature, so `get.sh` stops before downloading), which a current Debian (12+), Ubuntu
(22.04+) or Fedora has. Run it again with a newer `get.sh` to unpack a newer release over the old
one; `deploy/.env` and your data are kept. Abuse cases: `tests/security/installer-bootstrap.test.ts`.

Not live yet: the script refuses until a release is pinned in it (`scripts/release.ts`). Until then, install from a
checkout (above).

### Read it before you run it (SEC-26, T9.01)

You run `install.sh` as root, so read it first: `less BokyBot/deploy/install.sh`. The script comes from your
`git clone` of the repository over HTTPS, and nothing checks the script itself. The one-liner above checks
the release archive's signature before it runs `install.sh` (D-10b); `get.sh` itself is as trusted as the
domain that serves it, so read it too. `sh deploy/install.sh --inspect` is a dry run: it prints the steps and
downloads a run would make, including the Dockerfile's base images, and changes nothing. It is the script
describing itself, so it can't tell you whether the script was swapped. Reading the file can.

### Hardening (SEC-26)

The Hub container runs with a **read-only root filesystem**, **all capabilities dropped**, `no-new-privileges`,
and a publish on **127.0.0.1 only**; it never mounts the Docker socket. The only writable places are the
`hub-data` volume and two size-capped tmpfs mounts (`/tmp`, a scratch home). Caddy and the tunnel sidecars
drop every capability (Caddy keeps only the one that binds ports 80 and 443) and use a read-only root
filesystem with a capped `/tmp`. Hindsight drops every capability.

Every download the installer makes (`get.docker.com` and the signed release) uses `curl --proto '=https'`,
which every supported distro's curl has (since 7.21.0, 2010).

### Keeping the Hub always on (H-85)

Project Mode's tick runs inside the Hub process, so the Hub has to be up for work to continue. The Hub
reattaches to interrupted card runs on boot and catches every project up with one tick, and it records a
heartbeat every minute (`hub.status`), so the screen can show a downtime gap. What it needs is a supervisor
that restarts it.

**Docker (the supported install).** `deploy/docker-compose.yml` already starts the Hub with
`restart: unless-stopped`, which brings it back after a crash or a Host reboot. `restart: always` is
equivalent here and survives a manual stop too; prefer `unless-stopped` so stopping it on purpose stays
stopped. Check it with `docker inspect --format '{{.HostConfig.RestartPolicy.Name}}' bokybot-hub-1`.

**systemd user unit with linger (a Hub from the checkout).** `BokyBot` in the unit must be your own
checkout, and `BOKY_TOKEN` must be set in an env file so the Hub keeps the same token across restarts:

```ini
# ~/.config/systemd/user/bokybot-hub.service
[Unit]
Description=BokyBot Hub
After=network-online.target

[Service]
WorkingDirectory=%h/BokyBot
EnvironmentFile=%h/.config/bokybot/hub.env
ExecStart=/usr/bin/env bun run packages/hub/src/main.ts
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
```

```sh
systemctl --user daemon-reload
systemctl --user enable --now bokybot-hub
loginctl enable-linger "$USER"   # keep the user manager (and the Hub) up after you log out
```

`hub.env` holds only `BOKY_TOKEN=…` (mode 600). The heartbeat and the downtime gap are in the Hub's data
directory, so a restart picks them up.

**launchd (macOS).** A LaunchAgent with `KeepAlive` does the same:

```xml
<!-- ~/Library/LaunchAgents/com.bokybot.hub.plist -->
<plist version="1.0"><dict>
  <key>Label</key><string>com.bokybot.hub</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/env</string><string>bun</string>
    <string>run</string><string>packages/hub/src/main.ts</string>
  </array>
  <key>WorkingDirectory</key><string>/Users/you/BokyBot</string>
  <key>EnvironmentVariables</key><dict>
    <key>BOKY_TOKEN</key><string>…</string>
  </dict>
  <key>KeepAlive</key><true/>
  <key>RunAtLoad</key><true/>
</dict></plist>
```

```sh
launchctl load ~/Library/LaunchAgents/com.bokybot.hub.plist
```

Keep the token in a mode-600 file read by a wrapper script rather than the plist itself, which is
world-readable by default.

### Updating from a signed release (SEC-26)

D-12 publishes each release as `SIGNED-RELEASE.json`: a manifest signed with the project's Ed25519 key that
names the version and the Hub image by digest. To switch this Hub to releases:

```sh
sudo sh BokyBot/deploy/install.sh --update --release-url https://github.com/BokyApps/BokyBot/releases/latest/download
```

Before anything runs, the installer:

1. downloads `SIGNED-RELEASE.json` from that URL;
2. checks it against the key pinned in `deploy/release-key.pub`. The check runs on the Bun inside the Hub image
   already on this machine, with no network and nothing writable, so the host needs no Bun of its own;
3. refuses a release that is unsigned, signed by another key, or **older than the installed one**, so an old
   signed release with a known bug can't be replayed to downgrade the Hub;
4. pulls the Hub image **by the digest it signs**, never by tag (Docker checks every byte against the digest);
5. restarts the Hub without building, and puts the previous image back if the new one doesn't become healthy.

The installed version and the URL are kept in `/var/lib/bokybot`. From then on, a plain `sudo sh
deploy/install.sh` checks for a newer release instead of rebuilding your checkout, so a re-run can't quietly
swap the verified image for whatever the checkout holds. `--from-checkout` builds the checkout once more on
purpose.

**Automatic updates:** `sudo sh deploy/install.sh --auto-update on` adds a systemd timer that runs the same
check once a day (`--auto-update off` removes it). The timer runs the installer as root with nobody watching,
so it is only turned on, and only runs, while root owns the checkout and is the only one who can write it
(`sudo chown -R root:root BokyBot && sudo chmod -R go-w BokyBot`). Otherwise whoever could edit `deploy/`
would get root at the next run.

**Not ready yet:**

- Until the project's release key is committed as `deploy/release-key.pub` (scripts/release.ts), there is no key to check against, and every
  update is refused.
- While the repository and its GHCR image are private, the release download and `docker pull` need credentials
  on this host (`docker login ghcr.io`, and a URL your host can fetch `SIGNED-RELEASE.json` from). The
  signature, not the host, is what's trusted, so any https mirror of that file works.
- Rotating the release key has no signed format yet: a new key reaches a Hub only through a `git pull` of a
  checkout that pins it.

### Rootless Docker (for Project Mode on this machine) (D-14)

Project Mode runs each card in a Docker sandbox with the network off and nothing mounted but the card's own
folder. That sandbox needs Docker on the machine it runs on. By default that is the Hub's own machine, but only
if the node there has a **rootless** Docker daemon of its own. The `docker` group, or the Hub's Docker socket,
would make the node root on this machine, and root can read `/data`, the vault key and `deploy/.env` (INV-25).

Pass `--rootless-docker` (or answer yes to the question) when the installer adds this machine as a device:

```sh
sudo sh /opt/BokyBot/deploy/install.sh --rootless-docker
```

First, the installer checks **as the node's user** that it can't reach the Hub. If any check fails, it stops
and says which one:

- the user is not in the `docker` group (remove it with `sudo gpasswd -d <user> docker`);
- it can't open the Hub's Docker socket;
- it can't read the Hub's data volume, which holds the vault key;
- it can't read `deploy/.env`;
- it can't write the checkout or any directory above it.

The last check means a checkout in your home folder won't pass. Keep it somewhere root owns:

```sh
sudo mv ~/BokyBot /opt/
sudo chown -R root:root /opt/BokyBot
sudo chmod -R go-w /opt/BokyBot
```

The host also needs Docker's rootless extras, `uidmap`, and a subordinate id range for the user:

```sh
sudo apt-get install docker-ce-rootless-extras uidmap
sudo usermod --add-subuids 100000-165535 --add-subgids 100000-165535 <user>
```

Then it runs `deploy/rootless-docker.sh` as that user. This gives the user a Docker daemon of its own at
`unix:///run/user/<uid>/docker.sock` and points the node's service at that socket with a systemd drop-in. To
repair it later, run `sudo -u <user> sh deploy/rootless-docker.sh`.

Without rootless Docker, a Project Mode project has to run on another device you own (H-72).

## 2. Your devices (laptops, Steam Deck, ...)

On each Linux device, as the user your bots should act as (no `sudo`):

```sh
curl -fsSL https://<your-hub>/install/node.sh | sh
```

It prints a link: open the link and sign in to the Hub to add the device. The
node then runs in the background, also after you log out (`systemctl --user status bokybot-node`).

- Give it a name: `... | sh -s -- --name "Steam Deck"`
- Remove it: `... | sh -s -- --uninstall`, then revoke the device in the Hub.
- The browser tool also needs Playwright on that device: `npm install -g playwright`.

On a Windows device, in PowerShell, as the user your bots should act as (no administrator rights):

```powershell
irm https://<your-hub>/install/node.ps1 | iex
```

It prints the same link: open it and sign in to add the device. The node then runs
quietly in the Windows System Tray (with no console window), prepares Computer Use
GUI support, and starts automatically every time you log in — including on laptop
battery power (`Get-ScheduledTask -TaskName BokyBotNode`). You can also download
`bokybot-node-windows-x64.exe` (or `arm64`) directly from the Hub's Add Devices page
and double-click it to pair and install itself into the System Tray.

- Give it a name: `& ([scriptblock]::Create((irm https://<your-hub>/install/node.ps1))) -Name "My PC"`
- Remove it: `& ([scriptblock]::Create((irm https://<your-hub>/install/node.ps1))) -Uninstall`, then revoke the
  device in the Hub.

macOS devices aren't supported yet. Phones use the Hub's web page for now.
