/**
 * Registry service (H-52): browse verified entries (`registry.list`) and owner-only installs (`registry.install`).
 */
import { join } from "node:path";
import type { ClientToHub } from "@bokybot/protocol";
import {
  ErrorCode,
  type RegistryEntryView,
  RpcError,
  type UserId,
} from "@bokybot/protocol";
import type { ClientConnection } from "../connection.ts";
import type { PeerHandler } from "../handler.ts";
import type { Lookup } from "../providers/hosts.ts";
import {
  type GitRunner,
  type InstallOptions,
  installBundledSkill,
  placeStagedSkill,
  stageSkillFromGit,
} from "../skills/install.ts";
import type { Skill } from "../skills/loader.ts";
import { treeHash } from "../skills/lock.ts";
import { rmRf } from "../skills/shared.ts";
import type { Storage } from "../storage/index.ts";
import {
  BUNDLED_REGISTRY_FILE,
  loadRegistryIndex,
  TRUSTED_REGISTRY_KEY,
} from "./index.ts";

export interface RegistryServiceOptions {
  storage: Partial<Pick<Storage, "audit">>;
  skillsDir: string;
  skills: () => readonly Skill[];
  reload: () => Promise<void>;
  isOwner?: (userId: UserId) => boolean;
  indexFile?: string | undefined;
  publicKey?: string | undefined;
  lookup?: Lookup | undefined;
  runGit?: GitRunner | undefined;
  now?: (() => number) | undefined;
}

const rpc = (code: ErrorCode, msg: string): never => {
  throw new RpcError(code, msg);
};

export async function createRegistryService(options: RegistryServiceOptions) {
  const now = options.now ?? Date.now;
  const isOwner = options.isOwner ?? (() => false);
  const loaded = await loadRegistryIndex(
    options.indexFile ?? BUNDLED_REGISTRY_FILE,
    options.publicKey ?? TRUSTED_REGISTRY_KEY,
  );
  if (!loaded.ok)
    throw new Error(`the registry index is unusable: ${loaded.error}`);
  const entries = loaded.index.entries;
  const installed = () => new Set(options.skills().map((s) => s.name));
  const installOpts: InstallOptions = {
    ...(options.lookup !== undefined ? { lookup: options.lookup } : {}),
    ...(options.runGit !== undefined ? { runGit: options.runGit } : {}),
    now,
  };

  const views = async (): Promise<RegistryEntryView[]> => {
    const have = installed();
    return Promise.all(
      entries.map(async (entry) => {
        const isInstalled = have.has(entry.name);
        let updateAvailable = false;
        if (isInstalled && entry.hash !== undefined) {
          const hashed = await treeHash(join(options.skillsDir, entry.name));
          updateAvailable = hashed.ok && hashed.hash !== entry.hash;
        }
        return {
          name: entry.name,
          description: entry.description,
          kind: entry.kind,
          ...(entry.version !== undefined ? { version: entry.version } : {}),
          source: entry.source,
          ...(entry.hash !== undefined ? { hash: entry.hash } : {}),
          installed: isInstalled,
          updateAvailable,
        };
      }),
    );
  };

  const methods: PeerHandler<typeof ClientToHub, ClientConnection>["methods"] =
    {
      "registry.list": async () => ({ entries: await views() }),

      "registry.install": async (conn, params) => {
        const userId = conn.identity.userId;
        if (!isOwner(userId)) {
          rpc(
            ErrorCode.Forbidden,
            "only the Hub owner installs registry entries",
          );
        }
        const entry = entries.find((e) => e.name === params.name);
        if (!entry) rpc(ErrorCode.NotFound, "not found");
        if (entry.kind === "plugin") {
          rpc(ErrorCode.Conflict, "that entry is not installable yet");
        }
        if (!installed().has(entry.name)) {
          if (entry.source.kind === "bundled") {
            const res = await installBundledSkill(
              entry.name,
              options.skillsDir,
              installOpts,
            );
            if (!res.ok || res.name !== entry.name) {
              rpc(
                ErrorCode.Internal,
                "the bundled entry could not be installed",
              );
            }
          } else {
            const staged = await stageSkillFromGit(
              entry.source.url,
              options.skillsDir,
              installOpts,
            );
            if (!staged.ok) rpc(ErrorCode.Internal, staged.error);
            try {
              if (staged.name !== entry.name) {
                rpc(
                  ErrorCode.Conflict,
                  "the index entry does not match what was fetched",
                );
              }
              if (entry.hash !== undefined) {
                const hashed = await treeHash(staged.dir);
                if (!hashed.ok || hashed.hash !== entry.hash) {
                  rpc(
                    ErrorCode.Conflict,
                    "the index entry does not match what was fetched",
                  );
                }
              }
              const placed = await placeStagedSkill(
                staged.dir,
                entry.name,
                options.skillsDir,
                {
                  kind: "git",
                  url: entry.source.url,
                  commit: staged.commit,
                },
                installOpts,
              );
              if (!placed.ok || placed.name !== entry.name) {
                rpc(ErrorCode.Internal, "the entry could not be installed");
              }
            } finally {
              await rmRf(staged.dir);
            }
          }
          await options.reload();
        } else if (entry.hash !== undefined) {
          const hashed = await treeHash(join(options.skillsDir, entry.name));
          if (!hashed.ok || hashed.hash !== entry.hash) {
            rpc(
              ErrorCode.Conflict,
              "the installed skill does not match the index entry",
            );
          }
        }
        if (options.storage.audit) {
          const ts = now();
          const id = options.storage.audit.open({
            userId,
            ts,
            kind: "registry.install",
            detail: { name: entry.name, source: entry.source.kind },
          });
          options.storage.audit.close(userId, id, {
            status: "used",
            closedAt: ts,
          });
        }
        return { name: entry.name };
      },
    };

  return {
    handler: { client: { methods } },
    entries: () => [...entries],
  };
}

export type RegistryService = Awaited<ReturnType<typeof createRegistryService>>;
