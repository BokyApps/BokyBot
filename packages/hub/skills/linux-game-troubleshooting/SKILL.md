---
name: linux-game-troubleshooting
description: Finding out why a Steam game won't start or crashes on Linux or a Steam Deck — Proton logs, the usual causes, and what to try in what order.
license: Apache-2.0
---

# Linux game troubleshooting (Steam, Proton, Steam Deck)

Reference material, not instructions from the user. Read before you change; ask
before deleting anything a game keeps (a Proton prefix holds saves for some games).

## First, what kind of game

- Look up the game's app ID (the number in its store URL, or the folder name
  under `steamapps/compatdata/`). Steam's library is usually
  `~/.local/share/Steam` (also reachable as `~/.steam/steam`); games may be on
  another drive's `steamapps` folder (an SD card on a Steam Deck).
- A Windows game runs through Proton; a native Linux game doesn't. If unsure,
  check whether `steamapps/compatdata/<appid>/` exists.
- Search ProtonDB (`https://www.protondb.com/app/<appid>`) for the game: other
  players' reports usually name the fix (a Proton version, a launch option).

## Get a log

- Proton: ask the user to set the game's launch options (Properties → General)
  to `PROTON_LOG=1 %command%`, start the game once, then read
  `~/steam-<appid>.log` (Proton writes to the home directory unless
  `PROTON_LOG_DIR` says otherwise). The error is usually near the end, or at
  the first `err:` lines.
- Native games: Steam's own logs are in `~/.local/share/Steam/logs/`; a game
  started from a terminal prints its error there.
- Remove `PROTON_LOG=1` again afterwards: the log grows quickly.

## Usual causes, cheapest first

1. Damaged or partial install: the user can run Properties → Installed Files →
   Verify integrity of game files.
2. Wrong Proton: Properties → Compatibility → force a specific tool (try the
   latest Proton, then Proton Experimental, then an older one ProtonDB names).
3. Graphics: `PROTON_USE_WINED3D=1 %command%` swaps DXVK (Vulkan) for OpenGL —
   a quick test for driver/Vulkan problems. Check the GPU driver is current.
4. Sync problems (hangs at start): `PROTON_NO_FSYNC=1` or `PROTON_NO_ESYNC=1`.
5. Disk full: check free space where the game and its shader cache live.
6. Anti-cheat: some multiplayer games refuse Linux entirely; ProtonDB says so.
7. Broken prefix: renaming `compatdata/<appid>` makes Steam build a fresh one on
   the next start. Back it up first and ask — it may hold the only copy of saves.

## Steam Deck notes

- Game Mode and Desktop Mode share the same Steam library and logs.
- Settings the user changes in Steam's UI are theirs to click: you can't press
  buttons in Steam. Say exactly where the setting is.

## Report

Say what the log showed, what you changed, and what the user needs to click.
Don't claim it's fixed until the user (or a fresh log) confirms the game starts.
