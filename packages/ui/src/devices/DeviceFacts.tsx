/**
 * What the Hub knows about one device (M-03, U-13): the facts the device reported about
 * itself, and the facts learned about it.
 *
 * The reported facts are the device's own words (source `node_info`), so they are untrusted
 * text: they go in as React text children, never as markup (INV-21). A reported fact cannot be
 * removed here — the device's next report writes it back. A learned fact is the owner's own
 * text (or the assistant's), and can be removed.
 *
 * The panel talks to the Hub itself, like `MemoryPanel`: it reads the facts, adds one and
 * removes one, and never shows the Hub's wording — one fixed sentence per failure, so a
 * server-authored string cannot reach the screen.
 */
import type { HubClient } from "@bokybot/client";
import { type DeviceFact, type DeviceId, ErrorCode } from "@bokybot/protocol";
import { useCallback, useEffect, useState } from "react";

const input =
  "min-h-11 w-full rounded-card border border-border bg-bg px-3 py-2 text-sm text-fg disabled:opacity-60";
const button =
  "min-h-11 rounded-card border border-border px-3 py-2 text-sm text-fg disabled:opacity-60";

/** The Hub's code on an error, or undefined when the failure was not one of ours. */
const codeOf = (e: unknown) =>
  typeof (e as { code?: unknown })?.code === "number"
    ? (e as { code: number }).code
    : undefined;

export interface DeviceFactsProps {
  client: Pick<HubClient, "deviceFacts" | "addDeviceFact" | "removeDeviceFact">;
  deviceId: DeviceId;
  /** The device's name, so the heading says which device this is about. */
  deviceName?: string;
  /** The facts to show before the first read, for a static render. */
  initialFacts?: readonly DeviceFact[];
}

export function DeviceFactsPanel({
  client,
  deviceId,
  deviceName,
  initialFacts,
}: DeviceFactsProps) {
  const [facts, setFacts] = useState<readonly DeviceFact[] | undefined>(
    initialFacts,
  );
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string>();

  const load = useCallback(async () => {
    const r = await client.deviceFacts(deviceId);
    setFacts(r.facts);
  }, [client, deviceId]);

  useEffect(() => {
    if (initialFacts) return;
    void (async () => {
      try {
        await load();
      } catch {
        // The panel still shows what it can: an empty list and one sentence.
        setFacts([]);
        setMessage(
          "Couldn't read what the Hub knows about this device. Try again.",
        );
      }
    })();
  }, [load, initialFacts]);

  /**
   * Adds a learned fact. The Hub cleans the text (controls become spaces, whitespace is
   * collapsed) and caps it, so the fact shown afterwards is the one the Hub kept, not the
   * draft. Writing the same text again is the same fact, so the returned one replaces it.
   */
  const add = async (raw: string) => {
    const wanted = raw.trim();
    if (wanted === "") {
      setMessage("Type what to remember first.");
      return;
    }
    setBusy(true);
    setMessage(undefined);
    try {
      const r = await client.addDeviceFact(deviceId, wanted);
      setFacts((f) =>
        f === undefined
          ? [r.fact]
          : [...f.filter((x) => x.key !== r.fact.key), r.fact],
      );
      setText("");
      setMessage("Saved.");
    } catch (e) {
      const code = codeOf(e);
      if (code === ErrorCode.InvalidParams) {
        setMessage(
          "That fact can't be saved. It may be too long, or this device already knows 50 facts.",
        );
      } else if (code === ErrorCode.NotFound) {
        setMessage("That device is gone.");
      } else {
        setMessage("Couldn't save that fact. Try again.");
      }
    } finally {
      setBusy(false);
    }
  };

  /**
   * Removes a learned fact. The Hub answers `removed: false` for a fact that is not there (or
   * not the caller's), so the list is left as it was and the screen says what happened.
   */
  const remove = async (key: string) => {
    setBusy(true);
    setMessage(undefined);
    try {
      const r = await client.removeDeviceFact(deviceId, key);
      if (!r.removed) {
        setMessage("That fact couldn't be removed.");
        return;
      }
      setFacts((f) => f?.filter((x) => x.key !== key));
      setMessage("Removed.");
    } catch (e) {
      const code = codeOf(e);
      if (code === ErrorCode.NotFound) {
        setMessage("That device is gone.");
      } else {
        setMessage("Couldn't remove that fact. Try again.");
      }
    } finally {
      setBusy(false);
    }
  };

  const reported = (facts ?? []).filter((f) => f.kind === "auto");
  const learned = (facts ?? []).filter((f) => f.kind === "learned");

  return (
    <section className="flex flex-col gap-3 rounded-card border border-border bg-surface p-3">
      <header className="flex flex-col gap-1">
        <h3 className="min-w-0 font-medium" dir="auto">
          {deviceName === undefined
            ? "What the Hub knows about this device"
            : `What the Hub knows about ${deviceName}`}
        </h3>
        <p className="text-sm text-muted">
          What the Hub remembers about this device. What the device says about
          itself is its own report; a learned fact is yours, or the assistant's.
        </p>
      </header>

      {facts === undefined ? (
        <p className="text-sm text-muted">Reading…</p>
      ) : (
        <>
          {reported.length > 0 ? (
            <div className="flex flex-col gap-1">
              <h4 className="text-sm font-medium">Reported by the device</h4>
              <ul className="flex flex-col gap-1">
                {reported.map((f) => (
                  <li key={f.key} className="break-words text-sm" dir="auto">
                    {f.text}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {learned.length > 0 ? (
            <div className="flex flex-col gap-1">
              <h4 className="text-sm font-medium">Learned</h4>
              <ul className="flex flex-col gap-1">
                {learned.map((f) => (
                  <li
                    key={f.key}
                    className="flex items-start justify-between gap-2 text-sm"
                  >
                    <span className="min-w-0 break-words" dir="auto">
                      {f.text}
                    </span>
                    <button
                      type="button"
                      className={`${button} shrink-0`}
                      aria-label={`Forget ${f.text}`}
                      disabled={busy}
                      onClick={() => void remove(f.key)}
                    >
                      Remove
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {facts.length === 0 ? (
            <p className="text-sm text-muted">
              Nothing known about this device yet. It reports what it is when it
              connects.
            </p>
          ) : null}

          <form
            className="flex flex-col gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void add(text);
            }}
          >
            <label className="flex flex-col gap-1 text-sm">
              <span className="sr-only">New fact about this device</span>
              <input
                className={input}
                value={text}
                maxLength={512}
                aria-label="New fact about this device"
                disabled={busy}
                placeholder="e.g. the repos live in D:\Code"
                onChange={(e) => setText(e.target.value)}
              />
            </label>
            <button
              type="submit"
              className={`${button} self-start`}
              disabled={busy}
            >
              {busy ? "Saving…" : "Add fact"}
            </button>
          </form>
        </>
      )}

      <p role="status" className="text-sm">
        {message}
      </p>
    </section>
  );
}
