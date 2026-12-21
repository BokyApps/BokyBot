# The bundled runtime sidecar

Tauri copies the unified multi-mode runtime sidecar from here into the app bundle, named
`bokybot-runtime` plus its target triple (for example
`bokybot-runtime-x86_64-unknown-linux-gnu`). It dispatches `--boky-mode=hub|node|mcp|commandcode-hook|opencode-go-key`
and is **not** committed.

Build both the sidecar and the staged read-only Hub resources in one command:

```sh
bun run --cwd apps/desktop sidecar
```
