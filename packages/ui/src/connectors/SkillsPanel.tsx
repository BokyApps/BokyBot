/**
 * The skills section of Settings (U-31): the owner-facing half of H-42's learning loop.
 *
 * A bot that finished a complex task drafts a SKILL.md. Nothing is installed until the owner
 * reads the exact text and approves it (INV-14), so this is where that happens: one row per
 * waiting draft, with the text it would install and, for a refinement, the diff against what
 * is installed.
 *
 * The draft is model output about a run that may have read untrusted content. It is rendered
 * as text and never as markup — `content`, `diff` and `description` go into text nodes and a
 * `<pre>`, and a tainted draft says so, so the owner knows what they are approving. The
 * injection review's findings (SEC-42) are shown too: they name the rules the text matched,
 * never the text, and the owner's approval is still the only thing that installs a skill
 * (INV-14).
 *
 * Approving installs instructions every run that enables the skill will read, so the Hub asks
 * for a recent sign-in first: `skill.approveProposal` answers `ReauthRequired`, and the panel
 * asks the user to confirm it's them, then retries (H-10).
 */
import type { HubClient } from "@bokybot/client";
import { ErrorCode, type SkillProposal } from "@bokybot/protocol";
import { useCallback, useEffect, useState } from "react";
import { Reauth } from "../settings/AccountPanel";
import type { AuthApi } from "../settings/auth-api";

const input =
  "min-h-11 w-full rounded-card border border-border bg-bg px-3 py-2 text-sm text-fg placeholder:text-muted";
const primary =
  "min-h-11 rounded-card bg-accent px-3 py-2 text-sm font-medium text-accent-fg disabled:opacity-60";
const danger =
  "min-h-11 rounded-card border border-border px-3 py-2 text-sm text-danger disabled:opacity-60";
const row =
  "rounded-card border border-border bg-surface p-3 flex flex-col gap-2 text-sm";

/** The error code of a failed call, so a step-up is answered differently from a conflict. */
const codeOf = (e: unknown) =>
  typeof (e as { code?: unknown })?.code === "number"
    ? (e as { code: number }).code
    : undefined;

const when = (at: number) =>
  new Date(at).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });

/** The Hub's mark on a diff it cut at 64 KiB (`learn.ts`). */
const cut = (diff: string) => diff.endsWith("\n…");

/** The row's heading, so a new draft and a refinement read differently. */
const headingOf = (p: SkillProposal) =>
  p.kind === "new" ? `New skill: ${p.name}` : `Refinement: ${p.name}`;

/** Names are lowercase (H-42's `NAME_RE`), so the filter is too. */
export const matches = (p: SkillProposal, filter: string) =>
  p.name.includes(filter.trim().toLowerCase());

/**
 * What a failed Approve or Drop does next: ask for a sign-in and retry, or say why and
 * reload the list (a stale row would otherwise sit there until a page reload). Pure, so the
 * mapping is tested without a DOM.
 */
export function afterFailure(
  code: number | undefined,
  p: SkillProposal,
  what: "approve" | "reject",
): "reauth" | { message: string; reload: boolean } {
  // Only Approve is retried after a sign-in, so only Approve may ask for one.
  if (code === ErrorCode.ReauthRequired && what === "approve") return "reauth";
  if (code === ErrorCode.Conflict) {
    return {
      message:
        p.kind === "new"
          ? `A skill called "${p.name}" is already installed. Drop this draft.`
          : `"${p.name}" changed since this draft was made, so it can't be applied. Drop it.`,
      reload: true,
    };
  }
  if (code === ErrorCode.InvalidParams) {
    return {
      message: `"${p.name}" is not the draft that was shown. The list is reloaded: read it again.`,
      reload: true,
    };
  }
  if (code === ErrorCode.NotFound) {
    return {
      message: `"${p.name}" was already decided somewhere else.`,
      reload: true,
    };
  }
  return {
    message:
      what === "approve"
        ? `The skill "${p.name}" couldn't be installed.`
        : `The draft "${p.name}" couldn't be dropped.`,
    reload: false,
  };
}

export function SkillsPanel({
  client,
  api,
  totp,
  initialProposals,
}: {
  client: Pick<
    HubClient,
    "skillProposals" | "skillApproveProposal" | "skillRejectProposal"
  >;
  api: AuthApi;
  /** Whether the user has TOTP on, for the re-auth prompt. */
  totp: boolean;
  /**
   * Where the list starts. Absent, it is fetched — but a list only an effect can produce can
   * be neither rendered to static HTML nor asserted against, which is why `DeviceApprove`
   * takes `initialCode` too: the proof and the tests hand a list in.
   */
  initialProposals?: readonly SkillProposal[];
}) {
  const [proposals, setProposals] = useState<SkillProposal[] | undefined>(
    initialProposals ? [...initialProposals] : undefined,
  );
  const [message, setMessage] = useState<string>();
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState<{
    id: string;
    what: "approve" | "reject";
  }>();
  const [reauth, setReauth] = useState<string>();

  const load = useCallback(async () => {
    try {
      const r = await client.skillProposals();
      setProposals(r.proposals);
    } catch {
      setMessage("The skill drafts couldn't be read.");
    }
  }, [client]);

  useEffect(() => {
    void load();
  }, [load]);

  const decide = async (p: SkillProposal, what: "approve" | "reject") => {
    setBusy({ id: p.id, what });
    setMessage(undefined);
    try {
      if (what === "approve") {
        await client.skillApproveProposal(p.id, p.hash);
        setMessage(`Installed "${p.name}".`);
      } else {
        await client.skillRejectProposal(p.id);
        setMessage(`Dropped "${p.name}".`);
      }
      // The call succeeded, so the row is decided: drop it here rather than reload. A reload
      // that failed would say nothing was installed when it was (review-48 #2).
      setProposals((xs) => xs?.filter((x) => x.id !== p.id));
    } catch (e) {
      const next = afterFailure(codeOf(e), p, what);
      if (next === "reauth") {
        // Installing a skill is a sensitive change: confirm it's the owner, then retry.
        setReauth(p.id);
        return;
      }
      setMessage(next.message);
      if (next.reload) await load();
    } finally {
      setBusy(undefined);
    }
  };

  if (reauth) {
    const again = proposals?.find((p) => p.id === reauth);
    return (
      <Reauth
        api={api}
        totp={totp}
        reason="Installing a skill changes what your bots do, so the Hub asks again."
        onDone={async (ok) => {
          const retry = again;
          setReauth(undefined);
          setBusy(undefined);
          if (!ok) {
            setMessage("Approving a skill needs you to confirm it's you.");
            return;
          }
          if (retry) await decide(retry, "approve");
        }}
      />
    );
  }

  // The list after the name filter. An empty result is not an empty Hub, so it gets its own
  // message naming the filter rather than the "no drafts are waiting" copy.
  const shown = proposals?.filter((p) => matches(p, filter));

  return (
    <section className="flex flex-col gap-3">
      <div>
        <h2 className="text-lg font-semibold">Skill drafts</h2>
        <p className="text-sm text-muted">
          Skills a bot has learned from your tasks. Nothing is installed until
          you read the exact text and approve it.
        </p>
      </div>

      {proposals === undefined ? (
        <p className="text-sm text-muted">Reading drafts…</p>
      ) : (
        <>
          <label className="flex flex-col gap-1 text-sm">
            <span className="text-muted">Filter by name</span>
            <input
              className={input}
              type="search"
              value={filter}
              placeholder="disk-check"
              onChange={(e) => setFilter(e.target.value)}
            />
          </label>

          {proposals.length === 0 ? (
            <p className="text-sm text-muted">
              No drafts are waiting. A bot proposes one after a task that took
              enough steps to be worth following again.
            </p>
          ) : shown !== undefined && shown.length === 0 ? (
            <p className="text-sm text-muted">No drafts match "{filter}".</p>
          ) : (
            <ul className="flex flex-col gap-3">
              {shown?.map((p) => (
                <li key={p.id} className={row}>
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <h3 className="font-medium">{headingOf(p)}</h3>
                    <span className="text-xs text-muted">
                      {when(p.createdAt)}
                    </span>
                  </div>
                  <p className="text-muted">{p.description}</p>
                  {/* SEC-42: what the automated injection review matched. It names the
                      rules, never the text, and it flags rather than gates: the owner
                      still decides, but they should know before they read it. */}
                  {p.reviewFindings && p.reviewFindings.length > 0 ? (
                    <p className="rounded-card border border-border bg-surface-2 px-3 py-2 text-sm text-danger">
                      The automatic review flagged this draft:{" "}
                      {p.reviewFindings.join(", ")}. A skill is a set of
                      instructions, so read it before you approve it.
                    </p>
                  ) : null}
                  {p.tainted ? (
                    <p className="rounded-card border border-border bg-surface-2 px-3 py-2 text-sm text-danger">
                      Drafted from a run that read untrusted content
                      {p.taintSources.length > 0
                        ? ` (${p.taintSources.join(", ")})`
                        : ""}
                      . Read it before you approve it: text inside it cannot be
                      trusted as instructions.
                    </p>
                  ) : null}

                  {p.kind === "refine" && p.diff !== undefined ? (
                    <>
                      <pre className="max-w-full max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-card bg-bg p-2 text-xs">
                        {p.diff}
                      </pre>
                      {/* INV-14: Approve installs `content`, not the diff. The diff hides
                            unchanged lines and the Hub cuts it at 64 KiB, so the whole
                            file is always one click away — and open when the diff was cut,
                            since an unseen tail is where injected text would sit. */}
                      <details open={cut(p.diff)}>
                        <summary className="cursor-pointer text-muted">
                          Whole SKILL.md
                        </summary>
                        {cut(p.diff) ? (
                          <p className="text-xs text-muted">
                            The diff was cut short. Read the whole file before
                            you approve it.
                          </p>
                        ) : null}
                        <pre className="max-w-full max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-card bg-bg p-2 text-xs">
                          {p.content}
                        </pre>
                      </details>
                    </>
                  ) : (
                    <pre className="max-w-full max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-card bg-bg p-2 text-xs">
                      {p.content}
                    </pre>
                  )}

                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      className={primary}
                      aria-label={`Approve and install ${p.name}`}
                      disabled={busy !== undefined}
                      onClick={() => void decide(p, "approve")}
                    >
                      {busy?.id === p.id && busy.what === "approve"
                        ? "Installing…"
                        : "Approve and install"}
                    </button>
                    <button
                      type="button"
                      className={danger}
                      aria-label={`Drop ${p.name}`}
                      disabled={busy !== undefined}
                      onClick={() => void decide(p, "reject")}
                    >
                      {busy?.id === p.id && busy.what === "reject"
                        ? "Dropping…"
                        : "Drop"}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </>
      )}

      <p role="status" className="text-sm">
        {message}
      </p>
    </section>
  );
}
