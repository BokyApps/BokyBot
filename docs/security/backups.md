# Backing up a Hub, and rotating its vault key (G5, SEC-23)

The Hub keeps everything in its data directory (`/data` in the container, `BOKY_DATA_DIR` outside one):

| File | What it is | Sensitivity |
|---|---|---|
| `bokybot.db` (+ `-wal`, `-shm`) | Every conversation, trace, memory, device, policy, and the vault's ciphertext | High: private conversations. Provider keys inside it are encrypted. |
| `vault.key` | The vault's master key, **only if** you didn't supply one (see below) | Critical: it opens every stored provider key and sign-in |
| `skills/` | Installed skills | Low |

A backup of `/data` is therefore as private as the conversations in it. Three rules cover it.

## 1. Keep the vault key out of the data volume

If `vault.key` is in the data directory, any backup of it holds both the encrypted secrets and the key that
opens them. The Hub warns about this at every start. Give it the key another way instead:

- **A Docker secret** (`BOKY_VAULT_KEY_FILE`, default `/run/secrets/boky_vault_key`), a file holding
  `openssl rand -base64 32`; or
- **`BOKY_VAULT_KEY`** in the environment, the same value.

To move an existing data-dir key to one of those, use its exact value: `base64 < /data/vault.key` (inside the
container), put that in the secret, restart, then delete `vault.key`. The Hub refuses to start with a key that
doesn't match the stored secrets, so a mistake is loud, not silent.

Keep a copy of the key somewhere **other** than the backup: a password manager is right for a household.
Without it, the stored provider keys and sign-ins in any backup are unrecoverable. Conversations aren't
encrypted by the vault and survive either way.

## 2. Encrypt the backup itself

Conversations are not encrypted at rest, so encrypt the backup:

- **restic** encrypts and authenticates everything in its repository (AES-256 with Poly1305-AES) with a
  password you keep. Point it at a local disk, a NAS or a cloud bucket.
- Or **`age`** / **`gpg`** over a tarball, if you prefer one file per backup.

An unencrypted copy on a USB stick or a shared drive is the leak G5 is about.

## 3. Take a consistent copy

SQLite in WAL mode keeps recent writes in `bokybot.db-wal`. Copying only `bokybot.db` while the Hub runs can
lose them. The simplest correct way for a household Hub is a short stop:

```sh
cd /path/to/bokybot/deploy            # where your docker-compose.yml is
umask 077                             # the copy is readable by you alone
docker compose stop hub
docker compose cp hub:/data ./hub-data-backup
docker compose start hub
chmod -R go-rwx ./hub-data-backup     # `cp` keeps the container's modes; make sure
restic -r /mnt/backup/bokybot backup ./hub-data-backup --exclude vault.key
rm -rf ./hub-data-backup
```

The unencrypted copy is the whole database, every conversation and trace included, for as long as it exists.
Keep it in a directory only you can read (never `/tmp`, which every local user can list and often read), and
delete it once the encrypted backup is made.

`docker compose cp` works on a stopped container. Run it from a nightly timer; the Hub is down for seconds. If
`sqlite3` is on the host and you'd rather not stop it, its online backup API gives a consistent copy of a live
database; write that copy into a private directory too:

```sh
umask 077
mkdir -p ~/bokybot-backup && chmod 700 ~/bokybot-backup
sqlite3 bokybot.db ".backup $HOME/bokybot-backup/copy.db"
```

Restoring is the reverse: stop the Hub, put the files back in the volume (owned by uid 1000, mode 700 on the
directory), start it with the **same** vault key.

## Rotating the vault key

Rotate when the key may have been exposed (a backup that held `vault.key` went somewhere it shouldn't, or
someone who knew it no longer should), or when moving it out of the data directory as a precaution.

1. Generate a new key: `openssl rand -base64 32`.
2. Set the **new** key as the Docker secret or `BOKY_VAULT_KEY`, and the **old** one as
   `BOKY_VAULT_KEY_PREVIOUS` (or, as a Docker secret file, `BOKY_VAULT_KEY_PREVIOUS_FILE`). (For a data-dir key, the old value is `base64 < /data/vault.key`; delete
   `vault.key` once the new key is in place.)
3. Restart the Hub. At startup it re-seals every stored secret under the new key in one transaction and logs
   `re-sealed N stored secrets`. If any secret fails to open with the old key, nothing changes and the Hub
   refuses to start, so a half-done rotation can't happen.
4. Remove `BOKY_VAULT_KEY_PREVIOUS` and restart. While it stays set, the Hub warns.
5. Treat backups taken before the rotation as holding the old key's secrets. If the reason was exposure,
   rotate the provider keys themselves too: re-sealing protects the vault, not a key someone already copied.

## Not covered

- **Encryption of the database at rest.** Conversations are protected by the disk, the volume's permissions and
  an encrypted backup, not by the Hub. Full-disk encryption on the host is the right layer for a household.
- **The `-wal` residue** of deleted conversations (threat model G7) lives until a checkpoint; a backup taken in
  between can hold it.
