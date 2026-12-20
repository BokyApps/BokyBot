import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { silentLogger } from "../../log.ts";
import type {
  GatewayEncryptedKvStore,
  GatewayInboundEvent,
} from "./contract.ts";
import {
  createKvSignalAuthState,
  createSilentBaileysLogger,
  createWhatsAppAdapter,
  normalizeWaJid,
} from "./whatsapp.ts";

function makeMemoryKv(): GatewayEncryptedKvStore & { size: () => number } {
  const store = new Map<string, string>();
  const keyOf = (cat: string, id: string) => `${cat}\0${id}`;
  return {
    get(category, ids) {
      const out: Record<string, string> = {};
      for (const id of ids) {
        const v = store.get(keyOf(category, id));
        if (v !== undefined) out[id] = v;
      }
      return out;
    },
    set(entries) {
      for (const { category, id, value } of entries) {
        const k = keyOf(category, id);
        if (value === null) store.delete(k);
        else store.set(k, value);
      }
    },
    listIds(category) {
      const prefix = `${category}\0`;
      const ids: string[] = [];
      for (const k of store.keys()) {
        if (k.startsWith(prefix)) ids.push(k.slice(prefix.length));
      }
      return ids;
    },
    clear() {
      store.clear();
    },
    size: () => store.size,
  };
}

describe("whatsapp adapter", () => {
  test("loads real baileys@7.2.4 (WASM) and round-trips all SignalDataTypeMap keys including message-secret and listIds", async () => {
    const baileys = await import("baileys");
    const kv = makeMemoryKv();
    const { state, saveCreds, clearAll } = createKvSignalAuthState(kv, baileys);

    expect(state.creds.registrationId).toBeGreaterThan(0);
    saveCreds();

    const secretBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    await state.keys.set({
      "pre-key": {
        "1": {
          public: new Uint8Array([10, 11]),
          private: new Uint8Array([12, 13]),
        },
      },
      session: { "12345.0": new Uint8Array([20, 21]) },
      "identity-key": { "12345": new Uint8Array([30, 31]) },
      "message-secret": {
        msg_key_1: { secret: secretBytes, timestampS: 1_700_000_000 },
      },
      "app-state-sync-key": {
        k1: { keyData: new Uint8Array([40, 41]) },
      },
    });

    const loaded = await state.keys.get("message-secret", ["msg_key_1"]);
    expect([...(loaded.msg_key_1?.secret ?? [])]).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8,
    ]);

    const appStateKey = await state.keys.get("app-state-sync-key", ["k1"]);
    expect(appStateKey.k1).toBeDefined();

    const listedIds: string[] = [];
    if (state.keys.listIds) {
      for await (const id of state.keys.listIds("message-secret")) {
        listedIds.push(id);
      }
    }
    expect(listedIds).toEqual(["msg_key_1"]);

    // Tombstone deletion
    await state.keys.set({ "message-secret": { msg_key_1: null } });
    const afterDel = await state.keys.get("message-secret", ["msg_key_1"]);
    expect(afterDel.msg_key_1).toBeUndefined();

    expect(kv.size()).toBeGreaterThan(0);
    clearAll();
    expect(kv.size()).toBe(0);
  }, 15_000);

  test("normalizes JIDs and provides a silent logger", () => {
    expect(normalizeWaJid("15551234567:12@s.whatsapp.net")).toBe(
      "15551234567@s.whatsapp.net",
    );
    expect(normalizeWaJid("987654:2@lid")).toBe("987654@lid");
    const log = createSilentBaileysLogger();
    expect(log.level).toBe("silent");
    expect(log.child()).toBe(log);
  });

  test("handles QR pairing, fromMe/status filtering, group mentions, text approvals, and 401 loggedOut reset", async () => {
    const baileys = await import("baileys");
    const kv = makeMemoryKv();
    const sentMessages: Array<{ jid: string; content: unknown }> = [];
    let socketCount = 0;
    let lastEv: EventEmitter | null = null;

    const fakeBaileys = {
      ...baileys,
      fetchLatestBaileysVersion: async () => ({
        version: [2, 3000, 1] as [number, number, number],
        isLatest: true,
      }),
      makeWASocket: () => {
        socketCount += 1;
        const ev = new EventEmitter();
        lastEv = ev;
        return {
          ev,
          user: {
            id: "15550001111:1@s.whatsapp.net",
            name: "BokyWA",
            lid: "111222:1@lid",
          },
          end: () => {},
          sendPresenceUpdate: async () => {},
          readMessages: async () => {},
          updateMediaMessage: async (m: unknown) => m,
          sendMessage: async (jid: string, content: unknown) => {
            sentMessages.push({ jid, content });
            return { key: { id: `wa_out_${sentMessages.length}` } };
          },
        };
      },
    } as unknown as typeof baileys;

    const adapter = createWhatsAppAdapter({
      loadBaileys: async () => fakeBaileys,
    });

    const qrs: Array<string | null> = [];
    const statuses: string[] = [];
    const inbound: GatewayInboundEvent[] = [];

    const session = await adapter.connect({
      gatewayId: "bgw_wa_1",
      config: { platform: "whatsapp" },
      credentials: { platform: "whatsapp" },
      allowPrivateHost: false,
      cursor: null,
      authKv: kv,
      logger: silentLogger,
      now: () => 1_700_000_000_000,
      signal: new AbortController().signal,
      onInbound: async (ev) => {
        inbound.push(ev);
      },
      onStatus: (u) => statuses.push(u.status),
      onQr: (qr) => qrs.push(qr),
      onSaveCursor: () => {},
    });

    // Wait for async fetchLatestBaileysVersion + socket creation
    await new Promise((r) => setTimeout(r, 20));
    expect(socketCount).toBe(1);
    const ev = lastEv as unknown as EventEmitter;

    ev.emit("connection.update", { qr: "2@qr-step-1" });
    ev.emit("connection.update", { connection: "open" });

    // Ignored: fromMe & status@broadcast
    ev.emit("messages.upsert", {
      type: "notify",
      messages: [
        {
          key: {
            id: "self_1",
            remoteJid: "15559998888@s.whatsapp.net",
            fromMe: true,
          },
          message: { conversation: "my own echo" },
        },
        {
          key: { id: "st_1", remoteJid: "status@broadcast", fromMe: false },
          message: { conversation: "status update" },
        },
        {
          key: {
            id: "grp_1",
            remoteJid: "120363000@g.us",
            participant: "15559998888:3@s.whatsapp.net",
            fromMe: false,
          },
          pushName: "Alice",
          messageTimestamp: 1_700_000_000,
          message: {
            extendedTextMessage: {
              text: "@BokyWA status?",
              contextInfo: { mentionedJid: ["15550001111:4@s.whatsapp.net"] },
            },
          },
        },
        {
          key: {
            id: "apr_1",
            remoteJid: "15559998888@s.whatsapp.net",
            fromMe: false,
          },
          pushName: "Alice",
          messageTimestamp: 1_700_000_005,
          message: { conversation: "approve 7h4k2p" },
        },
      ],
    });

    await new Promise((r) => setTimeout(r, 30));

    expect(qrs).toEqual(["2@qr-step-1", null]);
    expect(statuses).toContain("qr_ready");
    expect(statuses).toContain("connected");
    expect(inbound).toHaveLength(2);
    if (inbound[0]?.kind === "message") {
      expect(inbound[0].chatKind).toBe("group");
      expect(inbound[0].senderId).toBe("15559998888@s.whatsapp.net");
      expect(inbound[0].mentionedBot).toBe(true);
    }
    expect(inbound[1]?.kind).toBe("message");
    if (inbound[1]?.kind === "message") {
      expect(inbound[1].text).toBe("approve 7h4k2p");
    }

    await session.sendMessage(
      {
        externalChatId: "15559998888:2@s.whatsapp.net",
        externalThreadId: "",
        text: "All good",
      },
      new AbortController().signal,
    );
    expect(sentMessages[0]?.jid).toBe("15559998888@s.whatsapp.net");

    // Save some auth data, then emit loggedOut (401) -> MUST clear KV and stop
    kv.set([{ category: "creds", id: "default", value: "{}" }]);
    ev.emit("connection.update", {
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: 401 } } },
    });
    // Late creds.update after loggedOut must NOT re-persist dead creds
    ev.emit("creds.update");
    await new Promise((r) => setTimeout(r, 30));
    expect(kv.size()).toBe(0);
    expect(statuses.at(-1)).toBe("disconnected");
    expect(socketCount).toBe(1);

    await session.close();
  });

  test("close() resolves cleanly without hanging while socket is open, prefers @s.whatsapp.net alt over LID, and enforces streaming media cap", async () => {
    const { Readable } = await import("node:stream");
    const baileys = await import("baileys");
    const kv = makeMemoryKv();
    let versionFetchCount = 0;
    let endCalled = 0;
    let streamDestroyed = false;
    let lastEv: EventEmitter | null = null;

    const fakeBaileys = {
      ...baileys,
      fetchLatestBaileysVersion: async () => {
        versionFetchCount += 1;
        return {
          version: [2, 3000, 9] as [number, number, number],
          isLatest: true,
        };
      },
      downloadMediaMessage: async (msg: { key?: { id?: string } }) => {
        const oversize = msg.key?.id === "doc_huge";
        const s = new Readable({
          read() {
            if (oversize) {
              this.push(Buffer.alloc(1024 * 1024));
            } else {
              this.push(Buffer.from([1, 2, 3, 4]));
              this.push(null);
            }
          },
          destroy(err, cb) {
            streamDestroyed = true;
            cb(err);
          },
        });
        return s;
      },
      makeWASocket: () => {
        const ev = new EventEmitter();
        lastEv = ev;
        return {
          ev,
          user: { id: "15550001111:1@s.whatsapp.net", name: "BokyWA" },
          // Deliberately do NOT emit connection.update close from end() to verify no deadlock!
          end: () => {
            endCalled += 1;
          },
          sendPresenceUpdate: async () => {},
          readMessages: async () => {},
          updateMediaMessage: async (m: unknown) => m,
          sendMessage: async () => ({ key: { id: "out_1" } }),
        };
      },
    } as unknown as typeof baileys;

    const adapter = createWhatsAppAdapter({
      loadBaileys: async () => fakeBaileys,
    });
    const inbound: GatewayInboundEvent[] = [];

    const session = await adapter.connect({
      gatewayId: "bgw_wa_open_close",
      config: { platform: "whatsapp" },
      credentials: { platform: "whatsapp" },
      allowPrivateHost: false,
      cursor: null,
      authKv: kv,
      logger: silentLogger,
      now: () => 1_700_000_000_000,
      signal: new AbortController().signal,
      onInbound: async (ev) => {
        inbound.push(ev);
      },
      onStatus: () => {},
      onQr: () => {},
      onSaveCursor: () => {},
    });

    await new Promise((r) => setTimeout(r, 20));
    const ev = lastEv as unknown as EventEmitter;
    ev.emit("connection.update", { connection: "open" });

    // LID addressing with phone JID alt + huge document stream
    ev.emit("messages.upsert", {
      type: "notify",
      messages: [
        {
          key: {
            id: "lid_1",
            remoteJid: "777888@lid",
            remoteJidAlt: "15551234567:2@s.whatsapp.net",
            fromMe: false,
          },
          message: { conversation: "hello via lid" },
        },
        {
          key: {
            id: "doc_huge",
            remoteJid: "15551234567@s.whatsapp.net",
            fromMe: false,
          },
          message: {
            documentMessage: {
              fileName: "bomb.bin",
              mimetype: "application/octet-stream",
            },
          },
        },
      ],
    });
    await new Promise((r) => setTimeout(r, 30));

    expect(inbound).toHaveLength(2);
    if (inbound[0]?.kind === "message") {
      expect(inbound[0].senderId).toBe("15551234567@s.whatsapp.net");
      expect(inbound[0].externalChatId).toBe("15551234567@s.whatsapp.net");
    }
    if (inbound[1]?.kind === "message") {
      await expect(
        inbound[1].attachments?.[0]?.download(new AbortController().signal),
      ).rejects.toThrow(/maximum size/i);
      expect(streamDestroyed).toBe(true);
    }

    // Calling close() while socket is STILL open MUST resolve promptly (no deadlock!)
    const closedInTime = await Promise.race([
      session.close().then(() => true),
      new Promise<boolean>((r) => setTimeout(() => r(false), 1_000)),
    ]);
    expect(closedInTime).toBe(true);
    expect(endCalled).toBe(1);
    expect(ev.listenerCount("connection.update")).toBe(0);

    // Second connect reuses cached Baileys version (only 1 fetch total)
    const session2 = await adapter.connect({
      gatewayId: "bgw_wa_open_close",
      config: { platform: "whatsapp" },
      credentials: { platform: "whatsapp" },
      allowPrivateHost: false,
      cursor: null,
      authKv: kv,
      logger: silentLogger,
      now: () => 1_700_000_001_000,
      signal: new AbortController().signal,
      onInbound: async () => {},
      onStatus: () => {},
      onQr: () => {},
      onSaveCursor: () => {},
    });
    expect(versionFetchCount).toBe(1);
    await session2.close();
  });
});
