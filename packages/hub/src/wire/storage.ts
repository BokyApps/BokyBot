/** RF-12: boot wiring for storage, vault (with rollback), push, skills, event stream, and byte stores. */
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
import {
  backfillMemberPrimaryBots,
  ensureMemberPrimaryBot,
  startConversation,
} from "../bots/index.ts";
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
  skillsDir?: string;
  syncLogLevel?: boolean;
  pushSend?: PushSender;
  heldPush?: (event: Event) => boolean;
  beforePush?: (userId: UserId, events: readonly Event[]) => void;
  observe?: (userId: UserId, events: readonly Event[]) => void;
}

export interface WireStorage {
  config: HubConfig;
  configDiagnostics: () => HubConfigDiagnostics;
  formatConfigDiagnostics: (pending: ConfigProvenance) => HubConfigDiagnostics;
  validateConfigSettings: (
    nextSettings: Record<string, unknown>,
  ) => ResolvedConfig;
  feature: (name: HubFeature) => boolean;
  storage: Storage;
  external: ReturnType<typeof createExternalSecrets> | undefined;
  vault: Vault;
  push: ReturnType<typeof createPush>;
  skillsDir: string;
  skills: () => Awaited<ReturnType<typeof loadSkills>>["skills"];
  reloadSkills: () => Promise<void>;
  stream: EventStream;
  seedUser: (userId: UserId) => void;
  facts: ReturnType<typeof deviceFactsRepo>;
  attachments: ReturnType<typeof createAttachmentStore>;
  xEmbeds: ReturnType<typeof createXEmbeds>;
  mcpPins: ReturnType<typeof createMcpPins>;
  audit: AuditService;
}

export async function wireStorage(deps: WireStorageDeps): Promise<WireStorage> {
  const { config: baseConfig, logger, now } = deps;
  const feature = (name: HubFeature): boolean => storage.hubSettings.get(name);
  const storage = openStorage({
    dir: baseConfig.dataDir,
    now,
    sharing: () => feature("sharing"),
  });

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
  if (deps.syncLogLevel) logger.setLevel?.(config.logLevel);

  const validateConfigSettings = (nextSettings: Record<string, unknown>) =>
    resolveConfigWithDbSettings(baseConfig, nextSettings);
  const formatConfigDiagnostics = (pending: ConfigProvenance) =>
    formatProvenanceDiagnostics(bootProvenance, pending);
  const configDiagnostics = () =>
    formatConfigDiagnostics(
      resolveConfigWithDbSettings(baseConfig, storage.hubConfigSettings.all())
        .provenance,
    );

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
    onPreferencesChanged: (userId, preferences) => {
      stream.commit((emit) =>
        emit(userId, {
          type: "push.preferences.changed",
          data: { preferences },
        }),
      );
    },
    onNotificationsCleared: (userId, data) => {
      stream.commit((emit) =>
        emit(userId, {
          type: "notifications.cleared",
          data,
        }),
      );
      return storage.events.headSeq(userId);
    },
    logger,
    now,
  });
  if (config.push.subject === DEFAULT_PUSH_SUBJECT) {
    logger.warn(
      "BOKY_PUSH_SUBJECT is unset; the default localhost contact may be rejected by some push services",
    );
  }

  const skillsDir = deps.skillsDir ?? join(config.dataDir, "skills");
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
  const seedUser = (userId: UserId) => {
    const ensured = ensureMemberPrimaryBot(storage, userId, now);
    if (ensured?.created) {
      stream.commit((emit) => {
        emit(userId, { type: "bot.changed", data: { bot: ensured.bot } });
        startConversation(storage, emit, userId, ensured.bot, now());
      });
      return;
    }
    if (storage.conversations.list(userId).length > 0) return;
    const bot =
      storage.bots.getPrimary(userId) ?? storage.bots.listVisible(userId)[0];
    if (!bot) return;
    stream.commit((emit) =>
      startConversation(storage, emit, userId, bot, now()),
    );
  };
  seedUser(BOOTSTRAP_USER_ID);
  const backfilledMembers = backfillMemberPrimaryBots(
    storage,
    stream,
    BOOTSTRAP_USER_ID,
    now,
  );
  if (backfilledMembers > 0) {
    logger.info("provisioned starter primary bots for existing members", {
      count: backfilledMembers,
    });
  }
  const facts = deviceFactsRepo(storage.db, now);
  const attachments = createAttachmentStore({
    dir: config.dataDir,
    attachments: storage.attachments,
    logger,
    now,
    maxUploadBytes: config.uploadMaxBytes,
  });
  const xEmbeds = createXEmbeds({ attachments, logger, now });
  const mcpPins = createMcpPins({ db: storage.db, audit: storage.audit, now });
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
    attachments,
    xEmbeds,
    mcpPins,
    audit,
  };
}
