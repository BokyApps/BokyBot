/**
 * U-13's device facts: what the Hub knows about one device. The device's own report and the
 * facts learned about it are told apart, only a learned fact can be removed, the text is
 * drawn as text, and a fact the Hub refuses is answered in one sentence that never quotes
 * the Hub's wording.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import {
  type DeviceFact,
  type DeviceId,
  ErrorCode,
  RpcError,
} from "@bokybot/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { DeviceFactsPanel } from "./DeviceFacts.tsx";

withDom();

const deviceId = "dev_0123456789ab" as DeviceId;

const reported = (text: string, key = "auto:hostname"): DeviceFact => ({
  key,
  kind: "auto",
  text,
  source: "node_info",
  updatedAt: 1_760_000_000_000,
});

const learned = (text: string): DeviceFact => ({
  key: `learned:${"a".repeat(64)}`,
  kind: "learned",
  text,
  source: "user",
  updatedAt: 1_760_000_000_000,
});

const never = () => new Promise<never>(() => {});
const noFacts = {
  deviceFacts: never,
  addDeviceFact: never,
  removeDeviceFact: never,
};

/** The panel reads the facts when it opens: wait for that read to land. */
const loaded = async (q: ReturnType<typeof rtl.within>) => {
  await rtl.waitFor(() => expect(q.queryByText("Reading…")).toBeNull());
};

describe("the device facts panel", () => {
  afterEach(() => rtl.cleanup());

  test("shows what the device reported and what was learned, and only a learned fact can be removed", () => {
    const html = renderToStaticMarkup(
      <DeviceFactsPanel
        client={noFacts}
        deviceId={deviceId}
        deviceName="Laptop"
        initialFacts={[
          reported("Hostname: boky-pc"),
          learned("The repos live in D:\\Code."),
        ]}
      />,
    );
    expect(html).toContain("What the Hub knows about Laptop");
    expect(html).toContain("Reported by the device");
    expect(html).toContain("Hostname: boky-pc");
    expect(html).toContain("Learned");
    expect(html).toContain("The repos live in D:\\Code.");
    // One Remove button: the reported fact comes back with the device's next report.
    expect(html.match(/Remove/g)?.length).toBe(1);
  });

  test("a fact is drawn as text, never as markup", () => {
    const html = renderToStaticMarkup(
      <DeviceFactsPanel
        client={noFacts}
        deviceId={deviceId}
        initialFacts={[
          reported("<img src=x onerror=alert(1)>", "auto:hostname"),
        ]}
      />,
    );
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });

  test("a device the Hub knows nothing about yet says so", () => {
    const html = renderToStaticMarkup(
      <DeviceFactsPanel
        client={noFacts}
        deviceId={deviceId}
        initialFacts={[]}
      />,
    );
    expect(html).toContain("Nothing known about this device yet");
  });

  test("the facts are read from the Hub when the panel opens", async () => {
    const asked: DeviceId[] = [];
    const view = rtl.render(
      <DeviceFactsPanel
        client={{
          deviceFacts: async (id) => {
            asked.push(id);
            return { facts: [reported("Hostname: boky-pc")] };
          },
          addDeviceFact: never,
          removeDeviceFact: never,
        }}
        deviceId={deviceId}
      />,
    );
    const q = rtl.within(view.container);
    expect(asked).toEqual([deviceId]);
    await rtl.waitFor(() =>
      expect(q.getByText("Hostname: boky-pc")).toBeDefined(),
    );
  });
});

describe("adding and removing a fact", () => {
  afterEach(() => rtl.cleanup());

  test("adding a fact sends the text and shows the fact the Hub kept", async () => {
    const sent: { deviceId: DeviceId; text: string }[] = [];
    const view = rtl.render(
      <DeviceFactsPanel
        client={{
          deviceFacts: async () => ({ facts: [] }),
          addDeviceFact: async (id, text) => {
            sent.push({ deviceId: id, text });
            // The Hub cleans the text, so the panel shows what it kept.
            return { fact: learned(text) };
          },
          removeDeviceFact: never,
        }}
        deviceId={deviceId}
      />,
    );
    const q = rtl.within(view.container);
    await loaded(q);
    const box = q.getByLabelText("New fact about this device");
    await rtl.act(async () => {
      rtl.fireEvent.change(box, {
        target: { value: "The repos live in D:\\Code." },
      });
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Add fact" }));
    });
    expect(sent).toEqual([{ deviceId, text: "The repos live in D:\\Code." }]);
    expect(q.getByText("The repos live in D:\\Code.")).toBeDefined();
    expect(q.getByRole("status").textContent).toContain("Saved");
  });

  test("a fact the Hub refuses says so in one sentence, and the text stays in the box", async () => {
    const view = rtl.render(
      <DeviceFactsPanel
        client={{
          deviceFacts: async () => ({ facts: [] }),
          addDeviceFact: async () => {
            throw new RpcError(
              ErrorCode.InvalidParams,
              "a device holds at most 50 learned facts",
            );
          },
          removeDeviceFact: never,
        }}
        deviceId={deviceId}
      />,
    );
    const q = rtl.within(view.container);
    await loaded(q);
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("New fact about this device"), {
        target: { value: "Another fact" },
      });
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Add fact" }));
    });
    const status = q.getByRole("status").textContent ?? "";
    expect(status).toContain("can't be saved");
    expect(status).not.toContain("50 learned facts");
    expect(
      (q.getByLabelText("New fact about this device") as HTMLInputElement)
        .value,
    ).toBe("Another fact");
  });

  test("removing a learned fact asks the Hub, and the fact leaves the list", async () => {
    const removed: { deviceId: DeviceId; key: string }[] = [];
    const view = rtl.render(
      <DeviceFactsPanel
        client={{
          deviceFacts: async () => ({
            facts: [learned("The repos live in D:\\Code.")],
          }),
          addDeviceFact: never,
          removeDeviceFact: async (id, key) => {
            removed.push({ deviceId: id, key });
            return { removed: true };
          },
        }}
        deviceId={deviceId}
      />,
    );
    const q = rtl.within(view.container);
    await loaded(q);
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: /Forget/ }));
    });
    expect(removed).toEqual([{ deviceId, key: `learned:${"a".repeat(64)}` }]);
    expect(q.queryByText("The repos live in D:\\Code.")).toBeNull();
    expect(q.getByRole("status").textContent).toContain("Removed");
  });

  test("a fact the Hub will not remove says so, and it stays in the list", async () => {
    const view = rtl.render(
      <DeviceFactsPanel
        client={{
          deviceFacts: async () => ({
            facts: [learned("The repos live in D:\\Code.")],
          }),
          addDeviceFact: never,
          removeDeviceFact: async () => ({ removed: false }),
        }}
        deviceId={deviceId}
      />,
    );
    const q = rtl.within(view.container);
    await loaded(q);
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: /Forget/ }));
    });
    expect(q.getByRole("status").textContent).toContain("couldn't be removed");
    expect(q.getByText("The repos live in D:\\Code.")).toBeDefined();
  });
});
