/**
 * RF-12: the Hub's boot wiring, extracted verbatim from `assemble.ts`. Storage and the vault
 * open first — a Hub that can't open its vault closes its database and refuses to start, the
 * one startup rollback the Hub has — then the owner's bootstrap row, Web Push (H-31), skills
 * (K-03), the event stream and the byte stores beside the database. Every other `wire/`
 * module is built on the struct this one returns.
 */

import { join } from "node:path";
import type {
  Event,
  HubConfigDiagnostics,
  HubFeature,
  UserId,
} from "@bokybot/protocol";
import { createAttachmentStore } from "../attachments/store.ts";
import { type AuditService, createAuditService } from "../audit/index.ts";
import { BOOTSTRAP_USER_ID } from "../auth.ts";
import { startConversation } from "../bots/index.ts";
import {
  type ConfigProvenance,
  DEFAULT_PUSH_SUBJECT,
  formatProvenanceDiagnostics,
  type HubConfig,
  type ResolvedConfig,
  resolveConfigWithDbSettings,
} from "../config.ts";
import { deviceFactsRepo } from "../memory/index.ts";
import { createMcpPins } from "../nodes/index.ts";
import {
  createPush,
  createPushSender,
  loadVapid,
  type PushSender,
} from "../push/index.ts";
import {
  loadSkills,
  removedSkillNames,
  seedBundledSkills,
} from "../skills/index.ts";
import { openStorage, type Storage } from "../storage/index.ts";
import { createEventStream, type EventStream } from "../stream/index.ts";
import { createExternalSecrets } from "../vault/external.ts";
import { openVault, type Vault, withExternalSecrets } from "../vault/index.ts";
import { createXEmbeds } from "../x-embeds/index.ts";
import type { WireContext } from "./common.ts";

export interface WireStorageDeps extends WireContext {
  /** Defaults to `<dataDir>/skills`. */
  skillsDir?: string;
  /**
   * RF-14: when true (production `main.ts`), updates `logger` to the DB-resolved `logLevel`
   * right after `hub_config_settings` loads so DB-configured log levels actually take effect.
   */
  syncLogLevel?: boolean;
  /**
   * Test hook (I-03's e2e): replaces the Web Push sender, so a test can observe the
   * wake-ups the real push service decides on. The sender's own rules (SEC-28) are its
   * own suite's ground; this must not change what a production Hub builds.
   */
  pushSend?: PushSender;
  /**
   * Optional push hold predicate.
   */
  heldPush?: (event: Event) => boolean;
  /**
   * Best-effort observer that runs before `push.notify` so target chats exist before previews are built.
   */
  beforePush?: (userId: UserId, events: readonly Event[]) => void;
  /**
   * Best-effort observer for committed events, never able to roll back the original event.
   */
  observe?: (userId: UserId, events: readonly Event[]) => void;
}

export interface WireStorage {
  /** RF-14: effective config after merging Layer 2 DB runtime settings (`env > settings > default`). */
  config: HubConfig;
  /** RF-14: produces secret-safe config diagnostics comparing boot-active config vs pending DB rows. */
  configDiagnostics: () => HubConfigDiagnostics;
  /** RF-14: formats diagnostics comparing boot-active provenance against a candidate pending provenance. */
  formatConfigDiagnostics: (pending: ConfigProvenance) => HubConfigDiagnostics;
  /** RF-14: validates a candidate DB runtime settings map against active bootstrap/env config. */
  validateConfigSettings: (
    nextSettings: Record<string, unknown>,
  ) => ResolvedConfig;
  /** DF-65: the owner's switches (`features.ts`), read at each use, so a change applies at once. */
  feature: (name: HubFeature) => boolean;
  storage: Storage;
  /** H-19: secrets kept outside the Hub, for the vault's own key and for provider keys. */
  external: ReturnType<typeof createExternalSecrets> | undefined;
  vault: Vault;
  push: ReturnType<typeof createPush>;
  skillsDir: string;
  skills: () => Awaited<ReturnType<typeof loadSkills>>["skills"];
  reloadSkills: () => Promise<void>;
  stream: EventStream;
  /**
   * The UI can only send into an existing conversation (starting one is a follow-up), so a
   * new user starts with one (I-01, H-11); the accounts service seeds members this way too.
   */
  seedUser: (userId: UserId) => void;
  facts: ReturnType<typeof deviceFactsRepo>;
  attachments: ReturnType<typeof createAttachmentStore>;
  xEmbeds: ReturnType<typeof createXEmbeds>;
  mcpPins: ReturnType<typeof createMcpPins>;
  audit: AuditService;
}

export async function wireStorage(deps: WireStorageDeps): Promise<WireStorage> {
  const { config: baseConfig, logger, now } = deps;
  // DF-65: the owner's switches (`features.ts`), read at each use, so a change applies at once.
  function feature(name: HubFeature): boolean {
    return storage.hubSettings.get(name);
  }
  const storage = openStorage({
    dir: baseConfig.dataDir,
    now,
    sharing: () => feature("sharing"),
  });

  // RF-14: merge Layer 2 DB runtime settings (strict `env > settings > default`). A corrupt
  // or disallowed DB row fails closed before startup continues, closing SQLite cleanly.
  let bootResolved: ResolvedConfig;
  try {
    bootResolved = resolveConfigWithDbSettings(
      baseConfig,
      storage.hubConfigSettings.all(),
    );
  } catch (e) {
    storage.close();
    throw e;
  }
  const { config, provenance: bootProvenance } = bootResolved;
  if (deps.syncLogLevel) {
    logger.setLevel?.(config.logLevel);
  }
  const validateConfigSettings = (nextSettings: Record<string, unknown>) =>
    resolveConfigWithDbSettings(baseConfig, nextSettings);
  const formatConfigDiagnostics = (pending: ConfigProvenance) =>
    formatProvenanceDiagnostics(bootProvenance, pending);
  const configDiagnostics = () =>
    formatConfigDiagnostics(
      resolveConfigWithDbSettings(baseConfig, storage.hubConfigSettings.all())
        .provenance,
    );

  // H-19: secrets kept outside the Hub, for the vault's own key and for provider keys.
  const external = config.externalSecrets
    ? createExternalSecrets({ config: config.externalSecrets, logger })
    : undefined;
  let vaultKey = config.vault;
  let builtIn: ReturnType<typeof openVault>;
  try {
    const vaultKeyRef = config.externalSecrets?.vaultKeyRef;
    if (external && vaultKeyRef) {
      const key = await external.loadVaultKey();
      if (!key) {
        throw new Error(
          "the vault key wasn't found where BOKY_VAULT_KEY_REF points; refusing to start",
        );
      }
      // Two different keys named at once: say so, as the Docker-secret case does, rather than
      // silently using one of them.
      if (
        config.vault.envSecret !== undefined &&
        config.vault.envSecret !== key
      ) {
        throw new Error(
          "BOKY_VAULT_KEY and BOKY_VAULT_KEY_REF hold different keys; set only one",
        );
      }
      vaultKey = { ...config.vault, envSecret: key };
    }
    builtIn = openVault({
      db: storage.db,
      dataDir: config.dataDir,
      key: vaultKey,
      logger,
    });
  } catch (e) {
    // A Hub that can't open its vault doesn't start, and mustn't leave the database open
    // either: on Windows that locks the data directory until the process exits.
    storage.close();
    throw e;
  }
  const vault = external
    ? withExternalSecrets(builtIn, external, BOOTSTRAP_USER_ID)
    : builtIn;

  if (!storage.users.get(BOOTSTRAP_USER_ID)) {
    storage.users.create({
      id: BOOTSTRAP_USER_ID,
      displayName: "Owner",
      role: "owner",
      createdAt: now(),
    });
  }

  // H-31: one VAPID key for the Hub, made on first start and sealed in the vault (S-07).
  const vapid = loadVapid({
    db: storage.db,
    vault,
    ownerId: BOOTSTRAP_USER_ID,
    logger,
    now,
  });
  const push = createPush({
    db: storage.db,
    vapidPublicKey: vapid.publicKey,
    send:
      deps.pushSend ??
      createPushSender({
        authorization: vapid.authorization,
        subject: config.push.subject,
        now,
      }),
    held: deps.heldPush ?? (() => false),
    // Live cross-device sync: the user's other open clients (Android's local notifications,
    // another browser's Settings) pick up new categories without a reconnect. `stream` is
    // built below; this only runs from an RPC, after boot.
    onPreferencesChanged: (userId, preferences) => {
      stream.commit((emit) =>
        emit(userId, {
          type: "push.preferences.changed",
          data: { preferences },
        }),
      );
    },
    logger,
    now,
  });
  if (config.push.subject === DEFAULT_PUSH_SUBJECT) {
    // Apple's push service reportedly rejects a localhost-style `sub`; the Home-Screen PWA
    // is the iOS path, so tell the operator to set a real contact (H-31 review).
    logger.warn(
      "BOKY_PUSH_SUBJECT is unset; the default localhost contact may be rejected by some push services",
    );
  }

  const skillsDir = deps.skillsDir ?? join(config.dataDir, "skills");
  // K-03: a bundled skill the owner removed through the curator stays removed.
  const seeded = await seedBundledSkills(skillsDir, {
    skip: removedSkillNames(storage.db),
  });
  for (const e of seeded.errors) {
    logger.warn("a bundled skill was not installed", { name: e.name });
  }
  let loaded = await loadSkills(skillsDir);
  for (const e of loaded.errors) {
    logger.warn("a skill was not loaded", { error: e.error });
  }
  const skills = () => loaded.skills;
  const reloadSkills = async () => {
    loaded = await loadSkills(skillsDir);
    storage.runtimeSessions.dropAll();
  };

  const stream = createEventStream({
    storage,
    logger,
    // H-31/H-82: push wake-ups (content-free unless the subscription opted in, AA-03) and
    // project summaries observe committed facts.
    // Best effort, after the commit; neither can roll back the original event.
    onEvents: (userId, events) => {
      if (deps.beforePush) {
        try {
          deps.beforePush(userId, events);
        } catch (err) {
          logger.error("a pre-push event observer threw", { userId, err });
        }
      }
      push.notify(userId, events);
      deps.observe?.(userId, events);
    },
  });
  // The UI can only send into an existing conversation (starting one is a follow-up), so a
  // new user starts with one, through the log so a client sees it on subscribe (I-01, H-11).
  // The owner picks starter bots in setup (W-03). A member gets only a conversation
  // with a bot the owner shares (H-20: one admin manages bots, Sarel 2026-10-10).
  const seedUser = (userId: UserId) => {
    if (storage.conversations.list(userId).length > 0) return;
    // W-03: boot never creates bots; existing Hubs retain their bots and chats.
    const bot = storage.bots.listVisible(userId)[0];
    if (!bot) return;
    stream.commit((emit) =>
      startConversation(storage, emit, userId, bot, now()),
    );
  };
  seedUser(BOOTSTRAP_USER_ID);
  const facts = deviceFactsRepo(storage.db, now);
  // U-23: images a tool produces. Bytes live beside the database, not in it.
  const attachmentStore = createAttachmentStore({
    dir: config.dataDir,
    attachments: storage.attachments,
    logger,
    now,
    maxUploadBytes: config.uploadMaxBytes,
  });
  // OB-80: an X post link on its own line becomes a card. The Hub is the only thing that
  // talks to X, and the avatar and images land in the attachment store (see `x-embeds/`).
  const xEmbeds = createXEmbeds({ attachments: attachmentStore, logger, now });
  const mcpPins = createMcpPins({ db: storage.db, audit: storage.audit, now });
  // Storage-backed and side-effect free, so it moves up beside its only dependency
  // (it was built between the providers and desktop wiring in the flat assembly).
  const audit = createAuditService({ storage });

  return {
    config,
    configDiagnostics,
    formatConfigDiagnostics,
    validateConfigSettings,
    feature,
    storage,
    external,
    vault,
    push,
    skillsDir,
    skills,
    reloadSkills,
    stream,
    seedUser,
    facts,
    attachments: attachmentStore,
    xEmbeds,
    mcpPins,
    audit,
  };
}
