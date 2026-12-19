import { describe, expect, test } from "bun:test";
import { createPrivateKey, createPublicKey, createVerify } from "node:crypto";
import { fromBase64Url, type UserId } from "@bokybot/protocol";
import { memoryStorage, seedTenant } from "../../testing/storage/testing.ts";
import { loadVapid } from "./vapid.ts";

/** The vault seam `loadVapid` uses: `put` seals a value, `get` reads it back. */
function fakeVault() {
  const store = new Map<string, string>();
  let n = 0;
  return {
    store,
    put: (_userId: UserId, kind: string, plaintext: string) => {
      const ref = `vlt_${kind}_${n++}`;
      store.set(ref, plaintext);
      return ref;
    },
    get: (_userId: UserId, ref: string) => store.get(ref) ?? null,
    delete: (_userId: UserId, ref: string) => store.delete(ref),
  };
}

function setup() {
  const storage = memoryStorage();
  const owner = seedTenant(storage, "Sarel", "owner").user.id;
  return { storage, owner, vault: fakeVault() };
}

const publicKeyRow = (storage: ReturnType<typeof setup>["storage"]) =>
  storage.db
    .query<{ public_key: string; vault_ref: string }, []>(
      "SELECT public_key, vault_ref FROM push_config WHERE id = 1",
    )
    .get();

describe("the Hub's VAPID key (H-31)", () => {
  test("is made once, kept in the vault, and reused on every later start", () => {
    const { storage, owner, vault } = setup();
    const first = loadVapid({ db: storage.db, vault, ownerId: owner });
    expect(first.publicKey).toMatch(/^[A-Za-z0-9_-]{87}$/);

    const row = publicKeyRow(storage);
    expect(row?.public_key).toBe(first.publicKey);
    // The private half is in the vault, not the database; the public half is not there.
    const sealed = vault.store.get(row?.vault_ref ?? "");
    expect(sealed).toBeTruthy();
    const der = fromBase64Url(sealed ?? "");
    expect(der).not.toBeNull();
    expect(() =>
      createPrivateKey({
        key: Buffer.from(der as Uint8Array),
        format: "der",
        type: "pkcs8",
      }),
    ).not.toThrow();

    const again = loadVapid({ db: storage.db, vault, ownerId: owner });
    expect(again.publicKey).toBe(first.publicKey);
  });

  test("authorization names the public key and signs a token it verifies against", () => {
    const { storage, owner, vault } = setup();
    const vapid = loadVapid({ db: storage.db, vault, ownerId: owner });
    const header = vapid.authorization(
      "https://fcm.googleapis.com",
      "mailto:admin@example.com",
      1_791_000_000_000,
    );
    expect(header.endsWith(`, k=${vapid.publicKey}`)).toBe(true);
    const jwt = header.replace(/^vapid t=/, "").replace(/, k=.*$/, "");
    const [h, c, signature] = jwt.split(".") as [string, string, string];
    const sig = fromBase64Url(signature);
    expect(sig).not.toBeNull();

    const der = fromBase64Url(
      vault.store.get(publicKeyRow(storage)?.vault_ref ?? "") ?? "",
    );
    const publicKey = createPublicKey(
      createPrivateKey({
        key: Buffer.from(der as Uint8Array),
        format: "der",
        type: "pkcs8",
      }),
    );
    expect(
      createVerify("SHA256")
        .update(`${h}.${c}`)
        .verify(
          { key: publicKey, dsaEncoding: "ieee-p1363" },
          Buffer.from(sig as Uint8Array),
        ),
    ).toBe(true);
  });

  test("a key the vault can't open is replaced, and its subscriptions are dropped", () => {
    const { storage, owner, vault } = setup();
    const first = loadVapid({ db: storage.db, vault, ownerId: owner });
    // A subscription bound to the old key: it can't be woken with a new one.
    storage.db
      .query(
        "INSERT INTO push_subscriptions (id, user_id, session, endpoint, p256dh, auth, content, failures, created_at) VALUES ('psh_x', ?, 's1', 'https://push.example/a', 'B', 'a', 'none', 0, 0)",
      )
      .run(owner);
    vault.store.clear();
    const again = loadVapid({ db: storage.db, vault, ownerId: owner });
    expect(again.publicKey).not.toBe(first.publicKey);
    expect(
      (
        storage.db
          .query("SELECT count(*) AS n FROM push_subscriptions")
          .get() as { n: number }
      ).n,
    ).toBe(0);
  });
});
