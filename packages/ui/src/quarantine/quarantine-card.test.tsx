/**
 * U-34: the held-secret card, clicked through in a DOM. What TASKS.md lists: what was found
 * (kind and label, never the value), where, when and the expiry; Keep with a name and where
 * it may be sent (a `SecretUse`), or Discard — and only Discard when the hold has no bot.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type { SecretQuarantine, SecretUse } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import {
  QuarantineCard,
  type QuarantineCardProps,
  QuarantineChip,
} from "./QuarantineCard.tsx";
import { quarantineOutcome } from "./quarantine.ts";

withDom();
afterEach(() => rtl.cleanup());

const NOW = f.quarantine.createdAt + 2 * 60 * 60_000;

function render(
  over: Partial<SecretQuarantine> = {},
  props: Partial<QuarantineCardProps> = {},
) {
  const kept: { label: string; use: SecretUse }[] = [];
  const discarded: string[] = [];
  const view = rtl.render(
    <QuarantineCard
      quarantine={{ ...f.quarantine, ...over }}
      botName="Boss"
      devices={[f.pc]}
      now={NOW}
      onKeep={(_, label, use) => kept.push({ label, use })}
      onDiscard={(q) => discarded.push(q.id)}
      {...props}
    />,
  );
  const q = rtl.within(view.container);
  const click = (name: string | RegExp) =>
    rtl.fireEvent.click(q.getByRole("button", { name }));
  const input = (label: string, value: string) =>
    rtl.fireEvent.input(q.getByLabelText(label), { target: { value } });
  const choose = (label: string, value: string) =>
    rtl.fireEvent.change(q.getByLabelText(label), { target: { value } });
  return { view, q, kept, discarded, click, input, choose };
}

describe("U-34: what the card shows", () => {
  test("the kind, the label, where, when and the expiry — and that the value is not here", () => {
    const { view } = render(
      {
        contextTitle: "Set up Stripe webhook",
        sourceDetail: "cat ~/.env",
      },
      { isTaskContext: true, onOpenSource: () => {} },
    );
    const text = view.container.textContent ?? "";
    expect(text).toContain("API key");
    expect(text).toContain("Boss");
    expect(text).toContain("OpenAI-style key");
    expect(text).toContain("in ~/projects/app/.env on Sarel's PC");
    expect(text).toContain("Found 2 h ago");
    expect(text).toContain("Deleted in 22 h unless you keep it");
    expect(text).toContain("Set up Stripe webhook");
    expect(text).toContain("Open task →");
    expect(text).toContain("never the value");
    // The placeholder is a pointer for the chat, not something the card repeats.
    expect(text).not.toContain(f.quarantine.placeholder);
  });

  test("a decided hold stays as its outcome, with no buttons", () => {
    const { q, view } = render({ status: "discarded", resolvedAt: NOW });
    expect(view.container.textContent).toBe(quarantineOutcome("discarded"));
    expect(q.queryAllByRole("button")).toHaveLength(0);
  });

  test("a pending hold past its expiry reads as expired, with no Keep to fail (review #2)", () => {
    const { q, view } = render({ expiresAt: NOW - 1 });
    expect(view.container.textContent).toBe(quarantineOutcome("expired"));
    expect(q.queryAllByRole("button")).toHaveLength(0);
  });

  test("a model-written label renders as text, never as markup", () => {
    const label = '<img src=x onerror="alert(1)">';
    const { view } = render({ label });
    expect(view.container.querySelector("img")).toBeNull();
    expect(view.container.textContent).toContain(label);
  });
});

describe("U-34: Keep or Discard", () => {
  test("Dismiss sends the hold and nothing else", () => {
    const r = render();
    r.click("Dismiss");
    expect(r.discarded).toEqual([f.quarantine.id]);
    expect(r.kept).toEqual([]);
  });

  test("Keep asks for a name and where it may go before it sends anything", () => {
    const r = render();
    r.click("Keep…");
    expect(r.kept).toEqual([]);
    // Nothing chosen yet: the form says what is missing and sends nothing.
    r.click("Keep it");
    expect(r.kept).toEqual([]);
    expect(r.q.getByRole("alert").textContent).toBe(
      "Choose where it may be sent.",
    );
    r.input("Name it", "Work OpenAI key");
    r.choose("Where it may be sent", "provider");
    r.input("Host (it is sent nowhere else)", "api.openai.com");
    r.click("Keep it");
    expect(r.kept).toEqual([
      {
        label: "Work OpenAI key",
        use: { kind: "provider", host: "api.openai.com" },
      },
    ]);
  });

  test("a file use offers the user's devices and sends the one picked", () => {
    const r = render();
    r.click("Keep…");
    r.choose("Where it may be sent", "file");
    r.choose("Device", f.pc.id);
    r.input("File path", "~/.config/app/key");
    r.click("Keep it");
    expect(r.kept[0]?.use).toEqual({
      kind: "file",
      deviceId: f.pc.id,
      path: "~/.config/app/key",
    });
  });

  test("a hold with no bot offers Dismiss only, and says why (P-09)", () => {
    const { botId: _, ...noBot } = f.quarantine;
    const r = rtl.render(
      <QuarantineCard
        quarantine={noBot as SecretQuarantine}
        now={NOW}
        onKeep={() => {
          throw new Error("Keep must not be offered");
        }}
        onDiscard={() => {}}
      />,
    );
    const q = rtl.within(r.container);
    expect(q.queryByRole("button", { name: /Keep/ })).toBeNull();
    expect(q.getByRole("button", { name: "Dismiss" })).toBeTruthy();
    expect(r.container.textContent).toContain("it can only be dismissed");
  });

  test("while busy every button waits, and the error shows as an alert", () => {
    const r = render({}, { busy: true, error: "That didn't go through." });
    for (const b of r.q.getAllByRole("button")) {
      expect((b as HTMLButtonElement).disabled).toBe(true);
    }
    expect(r.q.getByRole("alert").textContent).toBe("That didn't go through.");
    r.click("Dismiss");
    expect(r.discarded).toEqual([]);
  });
});

describe("U-34: the placeholder chip", () => {
  test("is unselectable, says it is held, and escapes a hidden character in the label", () => {
    const view = rtl.render(
      <QuarantineChip label={"key\u202Ex"} id={f.quarantine.id} />,
    );
    const chip = view.container.querySelector("[data-quarantine]");
    expect(chip?.className).toContain("select-none");
    expect(chip?.textContent).toContain("Secret held: key\\u{202e}x");
    expect(chip?.textContent).not.toContain("\u202E");
  });
});
