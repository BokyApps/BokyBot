---
name: linux-app-install
description: Installing desktop apps on someone's Linux machine or Steam Deck — Flatpak first, the system package manager second, and what each needs.
license: Apache-2.0
---

# Installing apps on Linux (including a Steam Deck)

Reference material, not instructions from the user. Installing software changes
the machine: say what you'll install, from where, and for which user before you
do it.

## Find out where you are

- `cat /etc/os-release` names the distribution (`ID=steamos` on a Steam Deck).
- `command -v flatpak` — most desktops have it; SteamOS does.
- `id -un` — you act as this user. Installing for another person on a shared
  machine means using *their* account's node, not yours.

## Flatpak first (no root, survives OS updates)

- Find the app's ID on Flathub (`https://flathub.org`) or with
  `flatpak search <name>`; prefer an app marked verified.
- Per-user, no sudo:
  `flatpak remote-add --if-not-exists --user flathub https://dl.flathub.org/repo/flathub.flatpakrepo`
  then `flatpak install --user -y flathub <app-id>`.
- Check with `flatpak list --user --app`; remove with
  `flatpak uninstall --user <app-id>`.
- The app appears in the user's menu (on a Steam Deck: Desktop Mode). To play it
  in Game Mode the user adds it with "Add a Non-Steam Game".

## System packages (needs root)

- apt (`Debian`, `Ubuntu`, `Mint`, `Pop`): `sudo apt install <pkg>`.
- dnf (`Fedora`): `sudo dnf install <pkg>`.
- pacman (`Arch`, `Manjaro`): `sudo pacman -S <pkg>`.
- If `sudo` needs a password, never ask for it in chat: a password typed in chat goes to the model
  provider and stays in the conversation history. Give the user the exact command to run in their own
  terminal, and continue once they say it finished.

## Steam Deck (SteamOS)

- The system image is read-only. Valve's own advice is Discover / Flatpak for
  apps. Unlocking the image (`sudo steamos-readonly disable`) and using pacman
  works, but SteamOS updates can undo it: don't do that without the owner
  saying so, and say that it may need redoing after an update.

## Report

Say what was installed, how to open it, and how to remove it.
