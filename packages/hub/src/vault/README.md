# The vault (H-15)

Provider API keys and OAuth tokens (asset A3) are stored here, encrypted, and nowhere else. Every other row
points at a secret by its `secretRef` (`vlt_` plus 26 base32 characters). The secret itself never travels:
`Provider.secretRef` carries the pointer, and only the Hub dereferences it (INV-07).

```ts
const vault = openVault({ db: storage.db, dataDir: config.dataDir, key: config.vault, logger });
const ref = vault.put(userId, "provider_api_key", apiKey); // → "vlt_…"
vault.get(userId, ref);    // the plaintext; null if missing or someone else's
vault.has(userId, ref);    // no decryption
vault.replace(userId, ref, "vault_item", values); // re-seal under the same ref (SV-02)
vault.delete(userId, ref);
```

`openVault` either returns a working vault or throws `VaultError`, and the Hub must not start without one.

## Decisions

### Cipher: AES-256-GCM from `node:crypto`, not libsodium secretbox

The task names libsodium's secretbox. We use AES-256-GCM through `node:crypto` instead, for three reasons:

- **No dependency.** `node:crypto` is part of the Bun runtime the Hub already ships. libsodium would add
  either a native addon or a WASM blob to the container, and that is paid for on every platform the CI
  matrix builds (AGENTS.md §4).
- **AAD.** secretbox (XSalsa20-Poly1305) has no associated data. Binding a ciphertext to its row would need
  `crypto_aead_*`, which is a different API from the one the task names anyway. GCM takes AAD natively.
- **Standard and accelerated.** AES-GCM is the standard AEAD, and it runs on AES-NI/ARMv8 hardware.

Each secret has its own random 96-bit nonce, drawn from the injected `randomBytes`. A random nonce with GCM
is safe for up to about 2³² encryptions per key, and a household vault holds dozens. Rotation (SEC-23) resets
the count anyway. ChaCha20-Poly1305 would also have done; we chose GCM because it is supported everywhere
`node:crypto` runs.

### AAD: the row's identity

The AAD is `["bokybot.vault", version, keyId, id, userId, kind]` as JSON. A ciphertext copied onto another
row, moved to another user, relabelled as another kind, or claimed under another key id or format does not
decrypt. It fails authentication instead (`tests/security/vault.test.ts`).

### Keys: one master key, HKDF-derived subkeys, a key id per row

The master key is 32 bytes. HKDF-SHA256 derives two values from it, under separate labels:

- **The sealing key.** It is held as a `KeyObject` so its material never shows in `console.log`, JSON or
  object keys.
- **A 64-bit key id.** It can be shown and logged safely: it is a PRF output and reveals nothing about the
  key.

Every row stores its `key_id` and its format `version`. At startup the vault refuses to open if any row was
sealed under a different key id ("wrong key"), or uses a format version this build doesn't know. This is the
hook SEC-23 needs for rotation: re-seal the rows under a new key id, then retire the old one.

### Where the master key comes from

Configuration is read only in `config.ts` (`HubConfig.vault`). The sources, in order:

1. **A Docker secret file**: `BOKY_VAULT_KEY_FILE`, default `/run/secrets/boky_vault_key`, holding the key
   in base64.
   - If the file isn't there, the vault moves on to the next source. When the variable is set explicitly,
     a missing file is an error instead.
   - The file is read through one descriptor opened with `O_NONBLOCK`, so a FIFO can't hang startup. It
     must be a regular file of at most 1024 bytes, and at most 1025 bytes are ever read.
   - There is no permission check. Swarm mounts secrets root-owned and 0444. Compose bind-mounts the host
     file and keeps its owner and mode, so protecting it is the operator's job on the host.
   - **On Windows the default path is never read.** It resolves to `C:\run\secrets\…`, which any local user
     can create, so there only a file that `BOKY_VAULT_KEY_FILE` names is read.
2. **`BOKY_VAULT_KEY`**: the key itself in base64 (`openssl rand -base64 32`). `config.ts` validates it,
   naming the variable and never the value. If a secret file is also present and holds a different key, the
   Hub refuses to start instead of guessing which is right.
3. **`<BOKY_DATA_DIR>/vault.key`**: 32 raw bytes, used only when the other two are absent.
   - **The directory first.** On POSIX, before trusting or creating the key, the vault checks the data
     directory through an open descriptor. It must be owned by the Hub's effective uid and must not be
     writable by group or others. Otherwise another user could swap in a key they know.
   - **Reading.** The file is opened with `O_NOFOLLOW | O_NONBLOCK` and checked through the open
     descriptor. The vault refuses to start if the file:
     - is a symlink, or isn't a regular file;
     - isn't owned by the Hub's uid, or is readable by group or others;
     - isn't exactly 32 bytes.

     It *refuses* rather than repairs: a key that was world-readable may already be exposed, and the
     operator has to know.
   - **First run.** The file is generated only while the vault holds no rows. It is written at 0600 under a
     temporary name, fsynced, and then hard-linked into place. A link never replaces an existing file, so
     when two Hubs start at once, the loser adopts the winner's key.

**Only the canonical spelling of a key is accepted**, from the environment and from the secret file. Base64
decoders accept several spellings of the same key: a last character with stray low bits, or a mix of the
base64 and base64url alphabets. The logger can only redact spellings it knows, so a non-canonical spelling
is refused rather than decoded.

A missing key with rows already stored is `VaultError("locked")`, and no key is generated. A new key would
orphan every stored secret.

`openVault` requires a logger, so a wiring can't silently lose key redaction. The vault logs which source it
used, the key id and the path, never the key. It registers the key with the logger's redaction (`addSecret`)
in base64, base64url and hex, and also as the exact text it was read as. It then warns:

- after generating a key, that the key must be copied somewhere other than the data volume;
- **whenever the key is in the data directory (G5)**: a backup of `/data` then holds both the ciphertext and
  the key that opens it. That is always true for source 3. For source 1 it is true only if the secret file's
  real path lies inside the data directory. A bind-mounted secret that merely shares a disk with the volume
  is not in its backups, and gets no warning.
- **on Windows, always.** The symlink and permission checks above rely on `O_NOFOLLOW` and POSIX mode bits,
  which Windows doesn't have. **Running the Hub on Windows is for development only.**

### Failing closed

`get` returns the plaintext, `null` (no such secret *for this user*), or throws `VaultError("decrypt")`. It
never returns anything else. With GCM, `update()` returns plaintext *before* `final()` has checked the tag.
The vault therefore returns nothing until the tag has verified, and it zeroes the unverified bytes on the
way out. Decoding is strict UTF-8, and `put` refuses lone surrogates, so what goes in is exactly what comes
out.

Another user's ref behaves exactly like a missing one: `null`, `false`, `false` (PR-29). The `user_id`
check is in the query itself, and the AAD repeats it.

Errors name the ref, the file, the variable or the key id, never a plaintext or a key. No error carries the
crypto library's error as its `cause`.

### Plaintext lifetime

The vault zeroes every Buffer it owns as soon as it is done with it: the UTF-8 encoding on `put`, the
decrypted bytes on `get`, the master key after derivation, and the read buffers. A JS string can't be
wiped, so the plaintext `get` returns lives until it is garbage-collected. Callers should use it right away
and keep no copy.

## For the next tasks

- **H-16 (providers).** Store `provider.secretRef = vault.put(...)`. When deleting a provider, delete its
  secret too, in the same transaction. A Hub-wide provider's secret belongs to its owner, so call
  `vault.get(provider.userId, …)`, and only after `providers.getUsable(requester, id)` has allowed the
  requester. Never pass a user id that came from a request.
- **SEC-23 (secrets hygiene)** is done; see below.

## Rotation and redaction (SEC-23)

- **Rotation.** Set the new key as usual and the old one in `BOKY_VAULT_KEY_PREVIOUS`, then restart. Every
  row under the old key id is opened with it and re-sealed under the new key (fresh nonce, the new key id in
  the AAD) in one transaction. If any row fails to open, the transaction rolls back and the Hub refuses to
  start, so no rotation is ever half done. A previous key that nothing is sealed under only earns a warning.
  Both keys are registered for log redaction. Operator steps: [`docs/security/backups.md`](../../../../docs/security/backups.md).
- **Known values are redacted.** The trade-off left open above is decided: every value `put` stores or `get`
  opens is registered with the logger (`addSecret`), and `delete` releases it. The logger keeps those
  plaintexts for the life of the process. A household vault holds dozens, and any caller of `get` already
  holds them; in exchange, a provider key printed by a tool, echoed by a model or quoted in a provider's
  error is scrubbed from the log, the trace, the model's context and the chat, in every spelling
  `secretForms` knows (`tests/security/secrets-hygiene.test.ts`).
- **The environment.** `main.ts` deletes every `BOKY_*` variable naming a token, key, secret or password
  from `process.env` once the config has read it, and the Hub's own children (Whisper, `git`) get an
  allowlist (`child-env.ts`). `/proc/<pid>/environ` still holds the start-up environment; only the Hub's
  own uid can read it.

## Secrets kept outside the Hub (H-19)

A provider's key, and the vault's master key, can live outside the Hub, behind the same ref interface
(`vault/external.ts`):

| Ref | Where it reads | Configure |
|---|---|---|
| `env:NAME` | `NAME` in the operator's env file | `BOKY_SECRETS_FILE=/run/secrets/boky.env` |
| `env:BOKY_SECRET_NAME` | the Hub's own environment, only names starting `BOKY_SECRET_` | **Bitwarden Secrets Manager:** name the secrets `BOKY_SECRET_…` and start the Hub with `bws run -- bokybot-hub`, which puts each in the environment under its name |
| `bao:path#field` | one field of an OpenBao (or Vault) KV v2 secret: `GET <addr>/v1/<mount>/data/<path>`, field under `data.data` | `BOKY_OPENBAO_ADDR`, `BOKY_OPENBAO_TOKEN_FILE` (the token is read from a file), `BOKY_OPENBAO_MOUNT` (default `secret`) |

- **The master key:** `BOKY_VAULT_KEY_REF=env:…` or `bao:…`. A Hub that can't read it refuses to start.
- **Who can use them:** only the owner, and only for a provider (`provider.add { apiKeyRef }`). An external ref
  resolves for the owner's id alone, so a member can't read the operator's secrets by naming one.
- **Nothing else in the environment** can be named: `BOKY_TOKEN`, `BOKY_VAULT_KEY`, `PATH` and the rest are out of
  reach. A `BOKY_` name that isn't `BOKY_SECRET_…` doesn't resolve from the env file either, so reusing the Compose
  `.env` as the secrets file doesn't expose the bootstrap token.
- **The master key's ref is the vault's only:** the ref `BOKY_VAULT_KEY_REF` names never resolves as a provider key,
  so a provider can't be pointed at it to send the master key to its server.
- **Caching:** OpenBao values are fetched when first used, then refreshed every 5 minutes; a failed refresh keeps
  the last good value, and a ref whose first fetch failed is retried on the next refresh. A rotated key is
  registered for log redaction under its new value.
- **`BOKY_OPENBAO_ADDR`** must be https, or plain http to a loopback host (judged on the parsed host; no userinfo). Deleting a provider never deletes the external secret.
- **Not done:** Bitwarden's own API (its secrets are decrypted client-side and need its SDK, a native dependency).
  `bws run` covers it without one.

### Writing to an external store (H-63)

`secret_request` with `use: "store"` binds a handle to a write, and the Hub tool `secret_save` performs it with the
machine credentials. Only the owner's handles are accepted, and every save asks the owner (even under Yolo).

| Backend | How | Configure |
|---|---|---|
| OpenBao (or Vault) KV v2 | `POST <addr>/v1/<mount>/data/<path>` with body `{ data: { value }, options: { cas: 0 } }` — create-only, an existing path is refused | `BOKY_OPENBAO_ADDR`, `BOKY_OPENBAO_TOKEN_FILE`, `BOKY_OPENBAO_MOUNT` (same as reads) |
| Bitwarden Secrets Manager | `bws secret create -- <key> <value> <project_id>` (`bws` on the Hub's `PATH`, as with `bws run -- bokybot-hub`) | `BOKY_BWS_ACCESS_TOKEN_FILE`, `BOKY_BWS_PROJECT_ID` |

The `bws` CLI takes the value as a command-line argument, so it is briefly visible in the Hub container's process
list; accepted for V1 (`docs/security/decisions.md`, 2026-10-13) rather than adding Bitwarden's native SDK. The
value is registered with the logger for the length of the write and never reaches a log line, an error or an audit
row. **The stock Hub image ships no `bws`:** a configured Bitwarden store fails with "bws could not be run" until
the operator adds the CLI to a derived image (or a sidecar on the Hub's `PATH`).
