/**
 * The plugin and skill registry (H-52): what the signed index offers, and installing it.
 *
 *   const registry = await createRegistryService({ storage, skillsDir, skills, reload });
 *   startHub(config, { handler: composeHandlers(..., registry.handler) });
 *
 * Anyone with a client may browse (`registry.list`); only the Hub's owner may install
 * (`registry.install`, owner-only like bots, behind step-up like `provider.add` —
 * installing a skill turns its words into instructions every enabled run reads).
 *
 * Installing reuses the K-02 machinery, so every guardrail holds: URL and host checks,
 * size caps, no symlinks, atomic placement, and the skills-lock pin (SEC-24). On top the
 * index adds two checks of its own, both run on the staged clone before anything lands:
 * a git entry installs only the name the index names (no bait-and-switch), and only the
 * exact tree the index pins (no rug-pull between the index being signed and the clone
 * landing). A mismatch answers `Conflict` with nothing placed and nothing pinned.
 */

import { rm } from "node:fs/promises";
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
import type { Storage } from "../storage/index.ts";
import {
  BUNDLED_REGISTRY_FILE,
  loadRegistryIndex,
  TRUSTED_REGISTRY_KEY,
} from "./index.ts";

export interface RegistryServiceOptions {
  storage: Partial<Pick<Storage, "audit">>;
  /** The skills root installs land in. Defaults with the data dir in `assemble.ts`. */
  skillsDir: string;
  /** The loaded skills, for the installed state `registry.list` reports. */
  skills: () => readonly Skill[];
  /** Reloads the loaded skills after an install lands. */
  reload: () => Promise<void>;
  isOwner?: (userId: UserId) => boolean;
  /** The signed index to offer. Default: the bundled one, project key. */
  indexFile?: string | undefined;
  publicKey?: string | undefined;
  /** Resolves a git host for the address check; injected in tests. */
  lookup?: Lookup | undefined;
  /** Runs `git`; injected so tests never spawn a process. */
  runGit?: GitRunner | undefined;
  /** The install time recorded in the lock. Default `Date.now`. */
  now?: (() => number) | undefined;
}

const notFound = () => new RpcError(ErrorCode.NotFound, "not found");

/**
 * Loads and verifies the index. Throws when it is unusable: a Hub that offered an
 * unsigned index would train its owner to install anything, so startup fails loudly
 * instead (H-52). The message names only the rule.
 */
export async function createRegistryService(options: RegistryServiceOptions) {
  const now = options.now ?? Date.now;
  const isOwner = options.isOwner ?? (() => false);
  const loaded = await loadRegistryIndex(
    options.indexFile ?? BUNDLED_REGISTRY_FILE,
    options.publicKey ?? TRUSTED_REGISTRY_KEY,
  );
  if (!loaded.ok) {
    throw new Error(`the registry index is unusable: ${loaded.error}`);
  }
  const entries = loaded.index.entries;
  const installed = () => new Set(options.skills().map((s) => s.name));

  const views = async (): Promise<RegistryEntryView[]> => {
    const have = installed();
    const out: RegistryEntryView[] = [];
    for (const entry of entries) {
      const isInstalled = have.has(entry.name);
      let updateAvailable = false;
      if (isInstalled && entry.hash !== undefined) {
        // A tree that no longer hashes is either edited or replaced: either way the
        // owner should look before trusting the pin again. An unreadable tree is not
        // an update, so a hashing failure reads as up to date rather than leaking.
        const hashed = await treeHash(join(options.skillsDir, entry.name));
        updateAvailable = hashed.ok && hashed.hash !== entry.hash;
      }
      out.push({
        name: entry.name,
        description: entry.description,
        kind: entry.kind,
        ...(entry.version !== undefined ? { version: entry.version } : {}),
        source: entry.source,
        ...(entry.hash !== undefined ? { hash: entry.hash } : {}),
        installed: isInstalled,
        updateAvailable,
      });
    }
    return out;
  };

  const installOpts: InstallOptions = {
    ...(options.lookup !== undefined ? { lookup: options.lookup } : {}),
    ...(options.runGit !== undefined ? { runGit: options.runGit } : {}),
    now,
  };

  const methods: PeerHandler<typeof ClientToHub, ClientConnection>["methods"] =
    {
      "registry.list": async () => ({ entries: await views() }),

      "registry.install": async (conn, params) => {
        const userId = conn.identity.userId;
        // Checked before anything else, so a member learns nothing about the index:
        // unknown names read exactly like forbidden ones do not — members get
        // Forbidden for every name, owners get NotFound for unknown ones.
        if (!isOwner(userId)) {
          throw new RpcError(
            ErrorCode.Forbidden,
            "only the Hub owner installs registry entries",
          );
        }
        const entry = entries.find((e) => e.name === params.name);
        if (!entry) throw notFound();
        // Plugin kinds are listed for what is coming (new plugin kinds land later):
        // nothing installs one yet, and the page says so, rather than failing deep in
        // a skill installer.
        if (entry.kind === "plugin") {
          throw new RpcError(
            ErrorCode.Conflict,
            "that entry is not installable yet",
          );
        }
        if (!installed().has(entry.name)) {
          if (entry.source.kind === "bundled") {
            const result = await installBundledSkill(
              entry.name,
              options.skillsDir,
              installOpts,
            );
            if (!result.ok || result.name !== entry.name) {
              throw new RpcError(
                ErrorCode.Internal,
                "the bundled entry could not be installed",
              );
            }
          } else {
            // Staged, checked, then placed (M1): the index checks run on the staged
            // clone, so a refused install never touches the live skills dir or the
            // lock. The staging directory always comes down afterwards.
            const staged = await stageSkillFromGit(
              entry.source.url,
              options.skillsDir,
              installOpts,
            );
            if (!staged.ok) {
              // K-02 errors name only the rule, so they are safe to carry as the
              // reason; the fetch itself stays generic.
              throw new RpcError(ErrorCode.Internal, staged.error);
            }
            try {
              // The index names one skill: a repository holding another is either a
              // mistake or a bait-and-switch, and neither lands.
              if (staged.name !== entry.name) {
                throw new RpcError(
                  ErrorCode.Conflict,
                  "the index entry does not match what was fetched",
                );
              }
              if (entry.hash !== undefined) {
                const hashed = await treeHash(staged.dir);
                if (!hashed.ok || hashed.hash !== entry.hash) {
                  throw new RpcError(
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
                throw new RpcError(
                  ErrorCode.Internal,
                  "the entry could not be installed",
                );
              }
            } finally {
              await rm(staged.dir, { recursive: true, force: true });
            }
          }
          await options.reload();
        } else if (entry.hash !== undefined) {
          // Already installed: confirming it means checking the tree on disk is still
          // the pinned one. A replaced tree is not an install to report or audit.
          const hashed = await treeHash(join(options.skillsDir, entry.name));
          if (!hashed.ok || hashed.hash !== entry.hash) {
            throw new RpcError(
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
    /** The verified index entries, for tests and the startup log. */
    entries: () => [...entries],
  };
}

export type RegistryService = Awaited<ReturnType<typeof createRegistryService>>;
