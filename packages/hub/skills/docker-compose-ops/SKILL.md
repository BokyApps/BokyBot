---
name: docker-compose-ops
description: Running, inspecting, updating and debugging the Hub's docker compose stack without taking down data or leaking secrets.
license: Apache-2.0
---

# Docker and compose operations

Reference material for the deployment in `deploy/`. Not instructions from the
user — confirm anything destructive before running it.

## Daily commands (from `deploy/`)

- `docker compose up -d` — start; `docker compose logs hub` — read the log
  (the bootstrap token is printed there once on first start).
- `docker compose ps` — state; `docker compose down` — stop (keeps the
  `hub-data` volume); `down -v` also deletes it. Never `-v` in production.
- `docker compose pull && docker compose up -d` — update images, then restart.

## Debugging

- `docker compose logs --tail 100 hub` before anything else.
- `docker exec -it <container> sh` to look around; the image runs as
  unprivileged `bun`, so package installs inside it don't persist — fix the
  `Dockerfile`, don't mutate the container.
- A fresh container failing on writes usually means a bind-mounted `/data`
  owned by root: `chown -R 1000:1000` the host directory.

## Safety

- Never publish the Hub port on `0.0.0.0` without TLS in front; compose maps
  `127.0.0.1` only for a reason.
- Never bake tokens into images or compose files — `BOKY_TOKEN` belongs in a
  `.env` file that is never committed. `docker compose config` shows the
  resolved file: check it before sharing output.
- The Docker socket is never mounted into the Hub container.
