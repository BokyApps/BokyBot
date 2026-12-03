# BokyBot

A self-hosted, personal AI assistant: the Hub runs on your own server, and nodes
on your devices give your bots hands on every machine you own.

## Install

On a Linux server or VM (Debian, Ubuntu or Fedora), run:

```sh
git clone https://github.com/BokyApps/BokyBot.git && sudo sh BokyBot/deploy/install.sh
```
OR, just let your agent (Claude Code, Codex, Antigravity, Grok, whatever) set it up for you.

The installer sets up Docker if needed, asks how your devices will reach the
Hub, starts it, and prints the address to open. The first person to open a new
Hub becomes its admin, so finish setup before you expose it.

To add a device, run this on it, with your Hub's address:

```sh
curl -fsSL https://<your-hub>/install/node.sh | sh
```

On Windows (PowerShell):

```powershell
irm https://<your-hub>/install/node.ps1 | iex
```

More options are in [`deploy/README.md`](deploy/README.md).

## Licence

AGPL-3.0 (see [`LICENSE`](LICENSE)); `packages/protocol` and `packages/client`
are Apache-2.0.
