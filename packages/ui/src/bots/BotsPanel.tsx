/**
 * The bots section of Settings (U-11): the owner's bots as cards, and the config behind one
 * (OB-40). The card says who a bot is and what it runs on; opening it replaces the list with
 * five collapsible sections (Instructions and Personality, Brain, Security, Tools and Skills,
 * Avatar) and one Save.
 *
 * Everyone manages their own bots and any bot owner may share their own non-host bots
 * (multi-user S1 + S3). A bot someone else shares is a read-only card, used from Chat.
 *
 * The security logic lives in `BotConfig`: the access confirmation before a widening and the
 * sharing fieldset (OB-96 removed SB-11's untrusted-model tick). Widening
 * asks the owner twice: once here, naming the bot, its model, its devices and its paths, and
 * once by the Hub, which wants a recent sign-in before a bot reaches further than it did
 * (SB-02).
 *
 * No `bot.*` method needs a recent sign-in today (the Hub's `STEP_UP_METHODS` lists none):
 * `bot.create`, `bot.update` and `bot.delete` only ever reach the caller's own bots. Should the
 * Hub start asking, a `ReauthRequired` still lands in the same confirm-it's-you flow the rest
 * of Settings uses, then the change is retried once. Deleting is the sharpest: OB-66's
 * `bot.delete` deletes the bot and every chat anyone has with it, members' included, and the
 * dialog says so before the owner confirms, because there is no undo.
 */
import type { HubClient } from "@bokybot/client";
import { useConnection, useDevices } from "@bokybot/client/react";
import {
  type Bot,
  type BotId,
  type Device,
  ErrorCode,
  isBotShared,
  type ProviderView,
  parseTosBanRiskError,
  type SkillCuratorEntry,
  type TosBanRiskErrorData,
  type UserId,
} from "@bokybot/protocol";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { ModelPickerClient } from "../brains/ModelPicker";
import type { BotEmailPanelClient } from "../connectors/BotEmailPanel.tsx";
import type { BotGatewaysPanelClient } from "../gateways/BotGatewaysPanel.tsx";
import { Reauth } from "../settings/AccountPanel";
import type { AuthApi, Member } from "../settings/auth-api";
import { useFeature } from "../shared/features.tsx";
import { useInlineEditor } from "../shared/inline-editor.ts";
import { SANDBOXED } from "./BotAccess.tsx";
import { BotCard } from "./BotCard.tsx";
import {
  BotConfig,
  type BotPatch,
  type BotSection,
  SetPrimaryConfirm,
  type ToolCatalogEntry,
} from "./BotConfig.tsx";
import type { BotReposClient } from "./BotRepos.tsx";
import {
  BotSharingPanel,
  type SharePerson,
  type SharingPatch,
} from "./BotSharing.tsx";
import { BOT_EDIT_REQUESTED, takeBotEditRequest } from "./bot-edit-request.ts";
import { TosBanRiskDialog } from "./TosSharingWarning.tsx";

const primary =
  "min-h-12 rounded-card bg-accent px-4 py-2 text-base font-semibold text-accent-fg disabled:opacity-60";

const codeOf = (e: unknown) =>
  typeof (e as { code?: unknown })?.code === "number"
    ? (e as { code: number }).code
    : undefined;

const SHARED_BOTS =
  "The ones other people share with you. The owner of a shared bot pays for its model. Your chats stay separate. Switch between them in Chat.";

/** A client with no store (a static render, a test double) never changes `botsVersion`. */
const noSubscription = () => () => {};

export interface BotsPanelProps {
  client: Pick<
    HubClient,
    "botList" | "botCreate" | "botUpdate" | "botDelete" | "skillCuratorStatus"
  > &
    ModelPickerClient &
    Partial<Pick<HubClient, "botSetPrimary" | "request" | "store">> &
    Partial<BotEmailPanelClient> &
    Partial<BotGatewaysPanelClient> &
    Partial<BotReposClient>;
  api: AuthApi;
  /** Whether the user has TOTP on, for the re-auth prompt. */
  totp?: boolean;
  /** Whether the caller is the Hub owner. */
  owner: boolean;
  /** The signed-in user, who may create, edit, delete, and share their own bots. */
  userId?: UserId | undefined;
  /** Alias for `userId` kept for multi-user S3 callers and tests. */
  me?: UserId | undefined;
  /** False while the live Hub WebSocket is still connecting; skips early failing loads. */
  connected?: boolean;
  /**
   * The caller's own devices: a folder may only be mounted on one of them (SB-02). The
   * panel itself is given them, so it renders without a live connection (the proof does).
   */
  devices?: readonly Device[];
  initialBots?: readonly Bot[];
  initialMembers?: readonly Member[];
  /**
   * The bot the config opens on, so it can be rendered to static HTML and asserted
   * against — the same reason `SkillsPanel` takes `initialProposals`.
   */
  initialEditing?: string;
  /** The providers the open config's model picker starts from, for a static render or a test. */
  initialProviders?: readonly ProviderView[];
  /**
   * The Hub's installed skills, for a static render or a test: the owner picks which of them
   * a bot may use (U-31). Absent, they are read from the Hub.
   */
  initialSkills?: readonly SkillCuratorEntry[];
  /** OB-41b: the Hub's tool catalogue, for a static render or a test. */
  initialToolCatalog?: readonly ToolCatalogEntry[] | undefined;
  /** OB-40: sections a config rendered straight to HTML starts with open. */
  initialOpenSections?: readonly BotSection[];
}

/**
 * The bots section as the app shows it: the panel, with the caller's own devices read from
 * the live connection. A folder may only be mounted on a device the caller owns (SB-02), so
 * a device shared with someone else is not offered.
 */
export function BotsSection(props: BotsPanelProps) {
  const devices = useDevices();
  const connection = useConnection();
  const user = connection.user;
  return (
    <BotsPanel
      {...props}
      userId={user?.id}
      connected={connection.state === "live"}
      devices={devices.filter(
        (d) => d.userId === user?.id && d.revokedAt === undefined,
      )}
    />
  );
}

export function BotsPanel({
  client,
  api,
  totp = false,
  owner,
  userId,
  me,
  connected = true,
  devices = [],
  initialBots,
  initialMembers,
  initialEditing,
  initialProviders,
  initialSkills,
  initialToolCatalog,
  initialOpenSections,
}: BotsPanelProps) {
  // DF-65: with sharing off a save leaves a bot's stored sharing exactly as it is.
  const sharing = useFeature("sharing");
  const callerId = userId ?? me;
  const canCreate = owner || callerId !== undefined;
  const isMine = useCallback(
    (b: Bot) => (callerId === undefined ? owner : b.userId === callerId),
    [owner, callerId],
  );
  const [members, setMembers] = useState<readonly Member[] | undefined>(
    initialMembers,
  );
  const [membersError, setMembersError] = useState(false);
  useEffect(() => {
    if (!owner || !api.members) return;
    let alive = true;
    api.members().then(
      (m) => {
        if (alive) setMembers(m);
      },
      () => {
        if (alive) setMembersError(true);
      },
    );
    return () => {
      alive = false;
    };
  }, [api, owner]);
  const [providers, setProviders] = useState<readonly ProviderView[]>(
    initialProviders ?? [],
  );
  useEffect(() => {
    let alive = true;
    const read = () => {
      void client.providerList().then(
        (r) => {
          if (alive) setProviders(r.providers);
        },
        () => {},
      );
    };
    read();
    window.addEventListener("provider-models-changed", read);
    return () => {
      alive = false;
      window.removeEventListener("provider-models-changed", read);
    };
  }, [client]);
  const [bots, setBots] = useState<readonly Bot[] | undefined>(initialBots);
  const [message, setMessage] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const [reauth, setReauth] = useState<() => void>();
  const [reauthReason, setReauthReason] = useState<string>();
  const [tosFallback, setTosFallback] = useState<{
    data: TosBanRiskErrorData;
    patch: BotPatch;
  } | null>(null);
  // Multi-user S3: the member's own bot whose sharing controls are open, and the people
  // they may share it with.
  const [sharingId, setSharingId] = useState<BotId>();
  const [primaryTargetId, setPrimaryTargetId] = useState<BotId>();
  const [people, setPeople] = useState<readonly SharePerson[]>();
  const [peopleError, setPeopleError] = useState(false);
  const [shareTos, setShareTos] = useState<{
    data: TosBanRiskErrorData;
    botId: BotId;
    patch: SharingPatch;
  } | null>(null);
  // DF-18/OB-40: "new", or the id of the bot whose card was opened; the config replaces the
  // list rather than opening inside a row.
  const editor = useInlineEditor<string>(initialEditing);
  const editing = editor.editing;
  // The card (or New bot button) to focus again when the config closes.
  const returning = useRef<string | undefined>(undefined);
  // OB-08b: "edit this bot" from Brains. Opened once the list is here and holds it, so a
  // slow `bot.list` still opens it; an already-mounted panel hears the request.
  const openRequested = useCallback(() => {
    if (!bots) return;
    const id = takeBotEditRequest((botId) =>
      bots.some((b) => b.id === botId && isMine(b)),
    );
    if (id === undefined) return;
    returning.current = id;
    editor.open(id, document.getElementById(`bot-edit-${id}`) ?? undefined);
  }, [isMine, bots, editor.open]);
  useEffect(() => {
    openRequested();
    window.addEventListener(BOT_EDIT_REQUESTED, openRequested);
    return () => window.removeEventListener(BOT_EDIT_REQUESTED, openRequested);
  }, [openRequested]);
  // The Hub's installed skills (U-31): the owner enables them per bot.
  const [skills, setSkills] = useState<
    readonly SkillCuratorEntry[] | undefined
  >(initialSkills);

  const load = useCallback(async () => {
    try {
      const r = await client.botList();
      setBots(r.bots);
      setMessage((cur) =>
        cur === "Your bots couldn't be read." ? undefined : cur,
      );
    } catch {
      setMessage("Your bots couldn't be read.");
    }
  }, [client]);

  // OB-03: a bot Boss made or changed shows up here at once, without a reload.
  // From the `client` prop, not `useHubSelector`: this panel also renders without a provider.
  const store = client.store;
  const botsVersion = useSyncExternalStore(
    store?.subscribe ?? noSubscription,
    () => store?.getState().botsVersion ?? 0,
    () => store?.getState().botsVersion ?? 0,
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: each bot.changed re-reads the list
  useEffect(() => {
    if (!connected) return;
    void load();
  }, [load, botsVersion, connected]);

  /**
   * The skills the Hub has, so the owner can turn one on or off for a bot. Only the owner
   * may read them (K-03) and only the owner may enable one (H-20), so a member never asks.
   */
  const loadSkills = useCallback(async () => {
    try {
      const r = await client.skillCuratorStatus();
      setSkills(r.skills);
    } catch {
      setMessage("The Hub's skills couldn't be read.");
    }
  }, [client]);

  useEffect(() => {
    if (owner) void loadSkills();
  }, [loadSkills, owner]);

  /**
   * A change, with the confirm-it's-you retry ready in case the Hub asks for a recent
   * sign-in. Today it doesn't for `bot.*` (see the header); this keeps a future gate from
   * reading as a plain failure. `reason` says what the Hub is asking about, in the owner's
   * words (SB-02).
   */
  const guarded = async (
    what: string,
    run: () => Promise<void>,
    reason?: string,
  ) => {
    setBusy(what);
    setMessage(undefined);
    try {
      await run();
    } catch (e) {
      if (codeOf(e) === ErrorCode.ReauthRequired) {
        setReauthReason(reason);
        setReauth(() => async () => {
          setBusy(what);
          setMessage(undefined);
          try {
            await run();
            setReauth(undefined);
            await load();
          } catch {
            setReauth(undefined);
            setMessage("That still didn't work. Confirm it's you and retry.");
          } finally {
            setBusy(undefined);
          }
        });
        return;
      }
      setMessage(why(e, what.split(":")[0] ?? what));
    } finally {
      setBusy(undefined);
    }
  };

  const remove = async (b: Bot) =>
    guarded(`delete:${b.id}`, async () => {
      await client.botDelete(b.id);
      editor.close();
      await load();
    });

  const canSetPrimary =
    typeof client.botSetPrimary === "function" ||
    typeof client.request === "function";

  const currentPrimaryName = bots?.find(
    (b) => isMine(b) && b.primary === true,
  )?.name;

  const setPrimaryEligible = (b: Bot): boolean =>
    canSetPrimary && isMine(b) && b.primary !== true && !isBotShared(b);

  const closePrimaryConfirm = () => {
    const id = primaryTargetId;
    setPrimaryTargetId(undefined);
    if (id !== undefined) {
      document.getElementById(`bot-set-primary-${id}`)?.focus();
    }
  };

  const makePrimary = (b: Bot) =>
    guarded(
      `primary:${b.id}`,
      async () => {
        if (typeof client.botSetPrimary === "function") {
          await client.botSetPrimary(b.id);
        } else if (typeof client.request === "function") {
          await client.request("bot.setPrimary", { botId: b.id });
        } else {
          return;
        }
        setPrimaryTargetId(undefined);
        editor.close();
        await load();
        setMessage(`"${b.name}" is now your primary bot.`);
      },
      `Make "${b.name}" your primary bot`,
    );

  /** Open one bot's config (or a new bot's), and refresh the skills it may choose from. */
  const openConfig = (id: string, opener?: HTMLElement) => {
    returning.current = id;
    if (owner) void loadSkills();
    editor.open(id, opener);
  };

  // Back on the list, focus the card that opened it (its element is new: the config
  // replaced the list). The inline editor's own restore cannot see the old node.
  useEffect(() => {
    if (editing !== undefined) return;
    const id = returning.current;
    if (id === undefined) return;
    returning.current = undefined;
    const target =
      id === "new"
        ? document.getElementById("bot-new")
        : document.getElementById(`bot-edit-${id}`);
    target?.focus();
  }, [editing]);

  const current = bots?.find((b) => b.id === editing && isMine(b));

  /** A member's own bot they may share: not full access and not their primary bot. */
  const shareable = (b: Bot): boolean =>
    sharing &&
    !owner &&
    callerId !== undefined &&
    b.userId === callerId &&
    b.sandbox.mode !== "host" &&
    b.primary !== true;

  const openSharing = (b: Bot) => {
    setSharingId(b.id);
    setPeopleError(false);
    if (!client.request) {
      setPeopleError(true);
      return;
    }
    client.request("bot.shareTargets", {}).then(
      (r) => setPeople(r.people),
      () => setPeopleError(true),
    );
  };

  const closeSharing = () => {
    const id = sharingId;
    setSharingId(undefined);
    if (id !== undefined) document.getElementById(`bot-share-${id}`)?.focus();
  };

  const saveSharing = (
    botId: BotId,
    patch: SharingPatch,
    acknowledge = false,
  ) => {
    guarded(`share:${botId}`, async () => {
      try {
        await client.botUpdate({
          botId,
          sharedWith: patch.sharedWith,
          ...(patch.sharedWith.length > 0
            ? { sharedDevices: patch.sharedDevices }
            : {}),
          ...(acknowledge ? { acknowledgeTosBanRisk: true } : {}),
        });
      } catch (err) {
        const tosErr = parseTosBanRiskError(err);
        if (tosErr) {
          setShareTos({ data: tosErr, botId, patch });
          return;
        }
        throw err;
      }
      closeSharing();
      await load();
    });
  };

  const save = (patch: BotPatch) => {
    guarded(editing === "new" ? "create" : `edit:${editing}`, async () => {
      // Bot Settings never sends sandbox, allowedDevices, repos, or safetyPreset so saving
      // instructions, brain, skills, or avatar can never wipe Security and Approvals config.
      const fields = {
        name: patch.name,
        ...(patch.avatar ? { avatar: patch.avatar } : {}),
        // DF-57: the brain carries the model and effort.
        ...(patch.brain !== undefined ? { brain: patch.brain } : {}),
        ...(sharing && owner
          ? {
              sharedWith: patch.sharedWith,
              ownerCanRead: patch.ownerCanRead,
              sharedMemory: patch.sharedMemory,
              ...(patch.sharedDevices !== undefined
                ? { sharedDevices: patch.sharedDevices }
                : {}),
            }
          : {}),
        instructions: patch.instructions,
        // OB-41: the personality sits beside the instructions; "" clears it.
        personality: patch.personality,
        // OB-40: `{}` replaces any per-bot image/x-search override an older bot carried;
        // the Hub-wide selection under Brains applies.
        capabilities: patch.capabilities,
        skills: patch.skills,
        // OB-41: sent only when the owner touched it; null clears the stored backup.
        ...(patch.backupBrain !== undefined
          ? { backupBrain: patch.backupBrain }
          : {}),
        ...(patch.allowSubtaskModels !== undefined
          ? { allowSubtaskModels: patch.allowSubtaskModels }
          : {}),
        ...(patch.allowOtherBrains !== undefined
          ? { allowOtherBrains: patch.allowOtherBrains }
          : {}),
        // RA-24/OB-41b: every enabled tool, device and other alike.
        tools: patch.tools,
        ...(patch.proactive !== undefined
          ? { proactive: patch.proactive }
          : {}),
        ...(patch.acknowledgeTosBanRisk === true
          ? { acknowledgeTosBanRisk: true }
          : {}),
      };
      let r: Awaited<ReturnType<typeof client.botUpdate>>;
      try {
        r =
          editing === "new"
            ? await client.botCreate({
                ...fields,
                // New bots always start Sandboxed with no devices; security is widened explicitly
                // in Settings → Security and Approvals.
                sandbox: SANDBOXED,
                allowedDevices: [],
              })
            : await client.botUpdate({
                botId: editing as BotId,
                ...fields,
              });
      } catch (err) {
        const tosErr = parseTosBanRiskError(err);
        if (tosErr) {
          setTosFallback({ data: tosErr, patch });
          return;
        }
        throw err;
      }
      editor.close();
      await load();
      // Any warning the Hub attached to the save is shown, not dropped.
      if (r.warnings?.length) setMessage(r.warnings.join(" "));
    });
  };

  const hasShared = bots?.some((b) => !isMine(b)) === true;

  return (
    <section className="flex flex-col gap-3">
      {editing !== undefined ? (
        <div ref={editor.ref} tabIndex={-1}>
          <BotConfig
            busy={busy !== undefined}
            owner={owner}
            bot={current}
            client={client}
            members={members}
            membersError={membersError}
            devices={devices}
            skills={skills}
            {...(initialProviders === undefined
              ? providers.length > 0
                ? { initialProviders: providers }
                : {}
              : { initialProviders })}
            {...(initialToolCatalog === undefined
              ? {}
              : { initialToolCatalog })}
            {...(initialOpenSections === undefined
              ? {}
              : { initialOpenSections })}
            onCancel={editor.close}
            onSave={save}
            onDelete={(b: Bot) => void remove(b)}
            deleting={busy === `delete:${editing}`}
            {...(canSetPrimary
              ? {
                  onSetPrimary: (b: Bot) => void makePrimary(b),
                  settingPrimary: busy === `primary:${editing}`,
                  currentPrimaryName,
                }
              : {})}
          />
        </div>
      ) : (
        <>
          <div>
            <h2 className="text-lg font-semibold">Bots</h2>
            <p className="text-sm text-muted">
              {canCreate
                ? "Your bots. Each one has its own instructions, tools and skills."
                : null}
              {canCreate && hasShared ? " " : null}
              {!canCreate || hasShared ? SHARED_BOTS : null}
            </p>
          </div>
          {canCreate ? (
            <div>
              <button
                type="button"
                id="bot-new"
                className={`flex items-center gap-2 ${primary}`}
                disabled={busy !== undefined}
                onClick={(e) => openConfig("new", e.currentTarget)}
              >
                <svg
                  aria-hidden="true"
                  viewBox="0 0 20 20"
                  className="size-5 shrink-0"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={2}
                >
                  <path
                    d="M10 4v12M4 10h12"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
                New bot
              </button>
            </div>
          ) : null}

          {bots === undefined ? (
            <p className="text-sm text-muted">Reading bots…</p>
          ) : bots.length === 0 ? (
            <p className="text-sm text-muted">
              {canCreate
                ? "No bots yet. Make one and it is here."
                : "No bot has been shared with you yet."}
            </p>
          ) : (
            <ul className="flex flex-col gap-3">
              {bots.map((b) => (
                <li key={b.id}>
                  {sharingId === b.id ? (
                    <BotSharingPanel
                      bot={b}
                      devices={devices}
                      people={people}
                      peopleError={peopleError}
                      busy={busy !== undefined}
                      onCancel={closeSharing}
                      onSave={(patch) => saveSharing(b.id, patch)}
                    />
                  ) : primaryTargetId === b.id ? (
                    <SetPrimaryConfirm
                      bot={b}
                      owner={owner}
                      currentPrimaryName={currentPrimaryName}
                      settingPrimary={busy === `primary:${b.id}`}
                      busy={busy !== undefined}
                      onConfirm={() => void makePrimary(b)}
                      onCancel={closePrimaryConfirm}
                    />
                  ) : (
                    <BotCard
                      bot={b}
                      devices={devices}
                      providers={providers}
                      canEdit={isMine(b)}
                      onOpen={(opener) => openConfig(b.id, opener)}
                      onShare={shareable(b) ? () => openSharing(b) : undefined}
                      onSetPrimary={
                        setPrimaryEligible(b)
                          ? () => setPrimaryTargetId(b.id)
                          : undefined
                      }
                      settingPrimary={busy === `primary:${b.id}`}
                    />
                  )}
                </li>
              ))}
            </ul>
          )}
        </>
      )}

      <p role="status" className="text-sm">
        {message}
      </p>
      {reauth ? (
        <Reauth
          api={api}
          totp={totp}
          {...(reauthReason === undefined ? {} : { reason: reauthReason })}
          onDone={async (ok) => {
            const again = reauth;
            setReauth(undefined);
            if (ok) await again();
          }}
        />
      ) : null}
      {shareTos ? (
        <TosBanRiskDialog
          data={shareTos.data}
          busy={busy !== undefined}
          onCancel={() => setShareTos(null)}
          onConfirm={() => {
            const { botId, patch } = shareTos;
            setShareTos(null);
            saveSharing(botId, patch, true);
          }}
        />
      ) : null}
      {tosFallback ? (
        <TosBanRiskDialog
          data={tosFallback.data}
          busy={busy !== undefined}
          onCancel={() => setTosFallback(null)}
          onConfirm={() => {
            const approved = tosFallback.patch;
            setTosFallback(null);
            save({ ...approved, acknowledgeTosBanRisk: true });
          }}
        />
      ) : null}
    </section>
  );
}

/**
 * A failed call, in one sentence that names what happened and never why in detail: the
 * Hub's own error text is never shown. `what` is the action (create, edit, delete), not a
 * bot's id or name.
 */
function why(e: unknown, what: string): string {
  const code = codeOf(e);
  if (code === ErrorCode.Forbidden) {
    return `You can't do that on this Hub (${what}).`;
  }
  if (code === ErrorCode.InvalidParams) {
    return what === "skills"
      ? "The Hub refused that: it has no skill by that name."
      : `The Hub refused that: check the model, the access and the instructions (${what}).`;
  }
  if (code === ErrorCode.NotFound) {
    return "That bot is gone. Refresh.";
  }
  if (code === ErrorCode.Conflict) {
    if (what === "primary") {
      return "Unshare this bot and disable any group chat gateways before setting it as your primary bot.";
    }
    if (what === "delete") {
      return "Your primary bot can't be deleted. Set another bot as primary first.";
    }
    return `Too many bots already (${what}).`;
  }
  return `That didn't work (${what}).`;
}
