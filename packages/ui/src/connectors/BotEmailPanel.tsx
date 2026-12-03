/**
 * BE-01/BE-05: Bot settings → Email. Paste a free AgentMail key and give the bot an
 * address. A key can be scoped to the whole organization, one pod or one inbox: an inbox
 * key is offered the address it already belongs to with one button, a pod key creates
 * inside its pod, and an organization key can either make a new address or use one that
 * already exists in AgentMail's console.
 *
 * The product rule is dead simple (AGENTS §4): a person knows a name or a choice; the
 * hosts, the scope and the poll cursor are the Hub's business. Nothing here keeps the key:
 * it goes over the socket in the Connect call and into the vault.
 */
import type { HubClient } from "@bokybot/client";
import type {
  AgentMailStatusView,
  BotEmailView,
  BotId,
} from "@bokybot/protocol";
import { useEffect, useState } from "react";
import { visible } from "../shared/text.ts";

export type BotEmailPanelClient = Pick<
  HubClient,
  | "agentMailStatus"
  | "agentMailConnect"
  | "agentMailInboxCreate"
  | "agentMailInboxAttach"
  | "agentMailInboxAvailable"
  | "agentMailInboxRemove"
>;

const input =
  "min-h-11 w-full min-w-0 rounded-card border border-border bg-bg px-3 py-2 text-sm text-fg placeholder:text-muted";
const primary =
  "min-h-11 rounded-card bg-accent px-3 py-2 text-sm font-medium text-accent-fg disabled:opacity-60";
const quiet =
  "min-h-11 rounded-card border border-border px-3 py-2 text-sm text-fg disabled:opacity-60";
const danger =
  "min-h-11 rounded-card border border-border px-3 py-2 text-sm text-danger disabled:opacity-60";

export const AGENTMAIL_CONSOLE = "https://console.agentmail.to";

/** The bot's name as an address's name part: `SysAdmin` → `sysadmin`. */
export function addressName(name: string): string {
  const slug = name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return slug.replace(/^[^a-z0-9]+/, "") || "bot";
}

export interface BotEmailPanelProps {
  botId: BotId;
  botName: string;
  /** Absent in a static render that has no Hub connection. */
  client?: BotEmailPanelClient | undefined;
  /** A static status, for the proof. */
  initial?: AgentMailStatusView | undefined;
}

export function BotEmailPanel({
  botId,
  botName,
  client,
  initial,
}: BotEmailPanelProps) {
  const [status, setStatus] = useState<AgentMailStatusView | undefined>(
    initial,
  );
  const [key, setKey] = useState("");
  const [name, setName] = useState(() => addressName(botName));
  const [busy, setBusy] = useState<
    "connect" | "create" | "attach" | "list" | "remove" | undefined
  >();
  const [error, setError] = useState<string | undefined>();
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [copied, setCopied] = useState(false);
  /** BE-05: AgentMail's existing addresses, once the person asks for them. */
  const [available, setAvailable] = useState<string[] | undefined>();

  useEffect(() => {
    if (!client || initial) return;
    let live = true;
    client.agentMailStatus().then(
      (r) => {
        if (live) setStatus(r.status);
      },
      () => {
        if (live) setError("The Hub couldn't read your email settings.");
      },
    );
    return () => {
      live = false;
    };
  }, [client, initial]);

  const inbox: BotEmailView | undefined = status?.inboxes.find(
    (one) => one.botId === botId,
  );
  const connected = status?.connected === true;
  const scope = status?.keyScope;
  // An older Hub (or a static fixture) that predates BE-05 saved organization keys, so an
  // absent scope is read as one rather than hiding the address form.
  const scopeType = scope?.type ?? "organization";
  const inboxKey = scope?.type === "inbox" ? scope : undefined;

  const run = async (
    what: "connect" | "create" | "attach" | "remove",
    work: () => Promise<AgentMailStatusView>,
  ) => {
    setBusy(what);
    setError(undefined);
    try {
      setStatus(await work());
    } catch (e) {
      setError(
        visible(
          e instanceof Error ? e.message : "That didn't work. Try again.",
        ),
      );
    } finally {
      setBusy(undefined);
    }
  };

  if (!client) {
    return (
      <p className="text-sm text-muted">Email is unavailable in this build.</p>
    );
  }

  // BE-05: use an inbox that already exists — an inbox key's own, or a chosen one from an
  // organization key's list.
  const attachExisting = async (address?: string) => {
    await run("attach", async () => {
      const attached = await client.agentMailInboxAttach({
        botId,
        ...(address !== undefined ? { address } : {}),
      });
      const all = await client.agentMailStatus();
      return {
        ...all.status,
        inboxes: [
          attached.inbox,
          ...all.status.inboxes.filter((one) => one.botId !== botId),
        ],
      };
    });
  };

  const showAvailable = async () => {
    setBusy("list");
    setError(undefined);
    try {
      setAvailable((await client.agentMailInboxAvailable()).addresses);
    } catch (e) {
      setError(
        visible(
          e instanceof Error ? e.message : "That didn't work. Try again.",
        ),
      );
    } finally {
      setBusy(undefined);
    }
  };

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div>
        <h3 className="text-sm font-semibold text-fg">Email</h3>
        <p className="text-xs text-muted">
          Give this bot an email address of its own. Mail to it opens a chat
          here; the bot replies from the same address when you ask it to.
        </p>
      </div>

      {error !== undefined ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}

      {inbox !== undefined ? (
        <div className="flex min-w-0 flex-col gap-2 rounded-card border border-border p-3">
          <p className="text-sm text-muted">This bot's address</p>
          <p className="min-w-0 wrap-anywhere text-base font-medium text-fg">
            {inbox.address}
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={primary}
              onClick={() => {
                void navigator.clipboard?.writeText(inbox.address).then(
                  () => {
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1500);
                  },
                  () => setError("Copy it by hand: the browser refused."),
                );
              }}
            >
              {copied ? "Copied" : "Copy"}
            </button>
            {confirmRemove ? (
              <>
                <button
                  type="button"
                  className={danger}
                  disabled={busy !== undefined}
                  onClick={() => {
                    void run("remove", async () => {
                      await client.agentMailInboxRemove(botId);
                      const next = await client.agentMailStatus();
                      return next.status;
                    }).then(() => setConfirmRemove(false));
                  }}
                >
                  {busy === "remove" ? "Removing…" : "Yes, remove it"}
                </button>
                <button
                  type="button"
                  className={quiet}
                  onClick={() => setConfirmRemove(false)}
                >
                  Keep it
                </button>
              </>
            ) : (
              <button
                type="button"
                className={quiet}
                onClick={() => setConfirmRemove(true)}
              >
                Remove address
              </button>
            )}
          </div>
          {confirmRemove ? (
            <p className="text-xs text-muted">
              {inboxKey !== undefined || inbox.attached === true ? (
                <>
                  Removing only forgets {inbox.address} here. The inbox stays at
                  AgentMail and keeps receiving mail; this bot just stops
                  listening. The chats it already made stay.
                </>
              ) : (
                <>
                  Removing deletes the inbox at AgentMail, so mail sent to{" "}
                  {inbox.address} bounces. The chats it already made stay.
                </>
              )}
            </p>
          ) : null}
        </div>
      ) : !connected ? (
        <div className="flex min-w-0 flex-col gap-2">
          <p className="text-sm text-fg">
            Paste a free AgentMail API key. It holds the bot's mail, and gives
            you 3 addresses, 3,000 emails a month and 100 sends a day.
          </p>
          <a
            className="text-sm text-accent underline"
            href={AGENTMAIL_CONSOLE}
            target="_blank"
            rel="noreferrer"
          >
            Get a free AgentMail key
          </a>
          <p className="text-xs text-muted">
            Already made an inbox in AgentMail's console? Its key works too —
            you'll be offered that address.
          </p>
          <label className="flex flex-col gap-1 text-sm text-fg">
            AgentMail API key
            <input
              className={input}
              type="password"
              autoComplete="off"
              value={key}
              onChange={(e) => setKey(e.currentTarget.value)}
              placeholder="Paste the key"
            />
          </label>
          <button
            type="button"
            className={primary}
            disabled={key.trim().length < 8 || busy !== undefined}
            onClick={() => {
              void run("connect", async () => {
                const next = await client.agentMailConnect({
                  apiKey: key.trim(),
                });
                setKey("");
                return next.status;
              });
            }}
          >
            {busy === "connect" ? "Checking…" : "Connect AgentMail"}
          </button>
        </div>
      ) : inboxKey !== undefined ? (
        // BE-05: the key already names its inbox, so there is nothing to choose.
        <div className="flex min-w-0 flex-col gap-2">
          <p className="text-sm text-fg">
            This key belongs to{" "}
            <span className="font-medium wrap-anywhere">
              {inboxKey.address ?? "one inbox"}
            </span>
          </p>
          <button
            type="button"
            className={primary}
            disabled={busy !== undefined || inboxKey.address === undefined}
            onClick={() => void attachExisting()}
          >
            {busy === "attach" ? "Using it…" : `Use it for ${botName}`}
          </button>
          <p className="text-xs text-muted">
            That address was made in AgentMail's console. This bot can use it,
            and removing it here won't delete it there.
          </p>
        </div>
      ) : (
        <div className="flex min-w-0 flex-col gap-2">
          <p className="text-sm font-medium text-fg">Make a new address</p>
          <label className="flex flex-col gap-1 text-sm text-fg">
            The name part
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <input
                className={`${input} max-w-[12rem]`}
                value={name}
                onChange={(e) => setName(addressName(e.currentTarget.value))}
                aria-label="Address name"
              />
              {scopeType === "organization" ? (
                <span className="text-sm text-muted">@agentmail.to</span>
              ) : null}
            </div>
          </label>
          <p className="text-xs text-muted">
            {scopeType === "organization"
              ? `${name}@agentmail.to — the bot can change nothing about the address after this, except by making another bot.`
              : "The address is made inside this key's pod; it shows here once it exists."}
          </p>
          <button
            type="button"
            className={primary}
            disabled={name.length === 0 || busy !== undefined}
            onClick={() => {
              void run("create", async () => {
                const next = await client.agentMailInboxCreate({
                  botId,
                  name,
                });
                const all = await client.agentMailStatus();
                return {
                  ...all.status,
                  inboxes: [
                    next.inbox,
                    ...all.status.inboxes.filter((one) => one.botId !== botId),
                  ],
                };
              });
            }}
          >
            {busy === "create"
              ? "Creating…"
              : scopeType === "organization"
                ? `Create ${name}@agentmail.to`
                : "Create the address"}
          </button>
          {scopeType === "organization" ? (
            <div className="flex min-w-0 flex-col gap-2 border-t border-border pt-2">
              <button
                type="button"
                className={quiet}
                disabled={busy !== undefined}
                onClick={() => void showAvailable()}
              >
                {busy === "list" ? "Looking…" : "Use an inbox you already made"}
              </button>
              {available !== undefined ? (
                available.length === 0 ? (
                  <p className="text-xs text-muted">
                    AgentMail doesn't have another address yet.
                  </p>
                ) : (
                  <ul className="flex min-w-0 flex-col gap-1">
                    {available.map((address) => (
                      <li key={address}>
                        <button
                          type="button"
                          className={`${quiet} w-full text-left wrap-anywhere`}
                          disabled={busy !== undefined}
                          onClick={() => void attachExisting(address)}
                        >
                          {busy === "attach" ? "Using it…" : address}
                        </button>
                      </li>
                    ))}
                  </ul>
                )
              ) : null}
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
