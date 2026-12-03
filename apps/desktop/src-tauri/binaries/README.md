# The bundled node

Tauri copies a sidecar from here into the app bundle, named `bokybot-node` plus its target
triple (for example `bokybot-node-x86_64-unknown-linux-gnu`). It is built and signed by the
release pipeline (S-03, D-12) and is **not** committed:

```sh
bun build --compile --root packages/node/src/files --outfile bokybot-node \
  packages/node/src/cli.ts packages/node/src/files/grep-worker.ts
```

The `--root` matters: without it the compiled node can't load its grep worker (S-03,
oven-sh/bun#29124). Copy the result here under the target-triple name before `tauri build`.
