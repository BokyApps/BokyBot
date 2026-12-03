/**
 * OB-64: the Wiki screen's "Waiting for you" list. A wiki change from a tainted or
 * unattended run is shown here, with the proposed text as plain text (INV-21), Approve and
 * Discard; an approve after the page changed is refused and changes nothing.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import {
  BotId,
  ErrorCode,
  type WikiPageMetaView,
  type WikiPendingWrite,
  WikiWriteId,
} from "@bokybot/protocol";
import { WikiPendingList } from "./WikiPending.tsx";
import { WikiScreen } from "./WikiScreen.tsx";

withDom();
afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
});

const PAGES: WikiPageMetaView[] = [
  { slug: "solar", title: "Solar", summary: "", updated: "2026-11-13" },
];

const pending = (over: Partial<WikiPendingWrite> = {}): WikiPendingWrite => ({
  id: WikiWriteId.parse("wwr_0123456789ab"),
  botId: BotId.parse("bot_0123456789ab"),
  kind: "write",
  reason: "tainted",
  taintSources: ["web"],
  slug: "solar",
  title: "Solar",
  summary: "The panels",
  preview: "# Solar\n\n14 panels.",
  length: "# Solar\n\n14 panels.".length,
  createdAt: 1_791_000_000_000,
  ...over,
});

function hub(answers: Record<string, (params: unknown) => unknown>) {
  const calls: [string, unknown][] = [];
  const client = {
    request: async (method: string, params: unknown) => {
      calls.push([method, params]);
      const answer = answers[method];
      if (!answer) throw new Error(`unexpected ${method}`);
      return answer(params);
    },
  } as never;
  return { client, calls };
}

describe("OB-64: the wiki's waiting list", () => {
  test("the screen asks the Hub for waiting changes when it opens", async () => {
    const { client, calls } = hub({
      "wiki.list": () => ({ pages: PAGES }),
      "wiki.pending": () => ({ writes: [pending()] }),
    });
    const view = rtl.render(<WikiScreen client={client} />);
    await rtl.waitFor(() =>
      expect(
        view.getByRole("heading", { name: "Waiting for you" }),
      ).toBeTruthy(),
    );
    expect(calls.some(([m]) => m === "wiki.pending")).toBe(true);
  });

  test("a change says what it is, the page it targets and why it waits", () => {
    const view = rtl.render(
      <WikiScreen
        client={{} as never}
        initialPages={PAGES}
        initialPending={[pending()]}
      />,
    );
    expect(view.getByRole("heading", { name: "Waiting for you" })).toBeTruthy();
    expect(view.getByRole("heading", { name: "Solar" })).toBeTruthy();
    expect(view.getByText(/Page:/)).toBeTruthy();
    expect(view.getByText(/read something outside your chat/)).toBeTruthy();
    expect(view.getByRole("button", { name: "Approve Solar" })).toBeTruthy();
    expect(view.getByRole("button", { name: "Discard Solar" })).toBeTruthy();
  });

  test("Approve applies the change and takes it off the list", async () => {
    const { client, calls } = hub({
      "wiki.approve": () => ({ approved: true }),
      "wiki.list": () => ({ pages: PAGES }),
    });
    const view = rtl.render(
      <WikiScreen
        client={client}
        initialPages={PAGES}
        initialPending={[pending()]}
      />,
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Approve Solar" }));
    });
    await rtl.waitFor(() =>
      expect(view.queryByRole("button", { name: "Approve Solar" })).toBeNull(),
    );
    expect(calls.find(([m]) => m === "wiki.approve")?.[1]).toEqual({
      id: "wwr_0123456789ab",
    });
    expect(view.getByRole("status").textContent).toContain(
      "Approved and saved.",
    );
  });

  test("an approve after the page changed says so plainly and keeps the change", async () => {
    const { client } = hub({
      "wiki.approve": () => {
        throw { code: ErrorCode.Conflict };
      },
      "wiki.list": () => ({ pages: PAGES }),
    });
    const view = rtl.render(
      <WikiScreen
        client={client}
        initialPages={PAGES}
        initialPending={[pending()]}
      />,
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Approve Solar" }));
    });
    await rtl.waitFor(() =>
      expect(view.getByText(/page changed since the bot saved/)).toBeTruthy(),
    );
    expect(view.getByRole("button", { name: "Approve Solar" })).toBeTruthy();
  });

  test("Discard drops the change", async () => {
    const { client, calls } = hub({
      "wiki.discard": () => ({ discarded: true }),
    });
    const view = rtl.render(
      <WikiScreen
        client={client}
        initialPages={PAGES}
        initialPending={[pending()]}
      />,
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByRole("button", { name: "Discard Solar" }));
    });
    await rtl.waitFor(() =>
      expect(view.queryByRole("button", { name: "Discard Solar" })).toBeNull(),
    );
    expect(calls.find(([m]) => m === "wiki.discard")?.[1]).toEqual({
      id: "wwr_0123456789ab",
    });
  });

  test("a cut preview asks the Hub for the whole text only when the user opens it", async () => {
    const full = "# Solar\n\nwith a much longer tail";
    const { client, calls } = hub({
      "wiki.pendingText": () => ({ text: full }),
    });
    const view = rtl.render(
      <WikiScreen
        client={client}
        initialPages={PAGES}
        initialPending={[
          pending({ preview: "# Solar\n\nwith a", length: full.length }),
        ]}
      />,
    );
    expect(calls.some(([m]) => m === "wiki.pendingText")).toBe(false);
    await rtl.act(async () => {
      rtl.fireEvent.click(view.getByText("Read the whole text"));
    });
    await rtl.waitFor(() =>
      expect(view.getByText(/with a much longer tail/)).toBeTruthy(),
    );
    expect(calls.find(([m]) => m === "wiki.pendingText")?.[1]).toEqual({
      id: "wwr_0123456789ab",
    });
  });

  test("the staged text is rendered as text, never as markup (INV-21)", () => {
    const evil = pending({
      title: '<img src=x onerror="alert(1)">',
      summary: "<script>alert(2)</script>",
      preview: "<script>alert(3)</script><b>bold</b>",
    });
    const view = rtl.render(<WikiPendingList writes={[evil]} />);
    const container = view.container;
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("b")).toBeNull();
    expect(container.textContent).toContain("<script>alert(3)</script>");
  });
});
