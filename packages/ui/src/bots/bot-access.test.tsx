/**
 * SB-08: the bot editor's Access section — what a bot may reach, the folders it may mount
 * on a device, and the confirmation the owner gives before it reaches further than it did.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type { BotSandbox, Device } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AccessConfirm, BotAccess, wideningSandbox } from "./BotAccess.tsx";

withDom();
afterEach(() => rtl.cleanup());

const devices: readonly Device[] = [f.vm];
const folderClient = {
  request: async (_method: string, params: { path?: string }) => ({
    path: params.path ?? "/home/boky",
    parent: null,
    entries: [],
    truncated: false,
  }),
} as unknown as Pick<import("@bokybot/client").HubClient, "request">;

describe("the access section", () => {
  test("it offers the three modes, each with the badge that says what it means", () => {
    const html = renderToStaticMarkup(
      <BotAccess
        client={folderClient}
        sandbox={{ mode: "sandboxed" }}
        devices={devices}
        onChange={() => {}}
      />,
    );
    expect(html).toContain("🔒");
    expect(html).toContain("Sandboxed");
    expect(html).toContain("📁");
    expect(html).toContain("Folders");
    expect(html).toContain("⚠");
    expect(html).toContain("Full access");
    // The mode in force is the one that is checked.
    expect(html).toMatch(/name="bot-access" checked="" value="sandboxed"/);
  });

  test("a shared bot is not offered full access", () => {
    const html = renderToStaticMarkup(
      <BotAccess
        client={folderClient}
        sandbox={{ mode: "sandboxed" }}
        devices={devices}
        shared
        onChange={() => {}}
      />,
    );
    // The Hub refuses a host bot that is shared (SB-02), so the choice is not offered.
    expect(html).toMatch(/<input[^>]*disabled[^>]*value="host"/);
    expect(html).toContain("have full access");
  });

  test("a folder says its path, its device and whether it may be written to", () => {
    const html = renderToStaticMarkup(
      <BotAccess
        client={folderClient}
        sandbox={{
          mode: "scoped",
          paths: [{ device: f.vm.id, path: "/home/boky/projects", ro: true }],
        }}
        devices={devices}
        onChange={() => {}}
      />,
    );
    expect(html).toContain("/home/boky/projects");
    expect(html).toContain("VM");
    // Both ways of mounting it are offered, and the read-only one is in force.
    expect(html).toContain("Read-only");
    expect(html).toContain("Read and write");
    expect(html).toMatch(/<option value="ro" selected="">Read-only/);
  });

  test("a folder the Hub would refuse is not added, and the rule is shown", async () => {
    const changes: BotSandbox[] = [];
    const view = rtl.render(
      <BotAccess
        client={folderClient}
        sandbox={{ mode: "scoped", paths: [] }}
        devices={devices}
        onChange={(s) => changes.push(s)}
      />,
    );
    const q = rtl.within(view.container);
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Folder"), {
        target: { value: "/home/boky/.ssh" },
      });
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Add folder" }));
    });
    // Nothing was added, and the owner is told the rule (SB-02).
    expect(changes).toHaveLength(0);
    expect(q.getByRole("alert").textContent).toContain(".ssh");
  });

  test("a folder on a device of the owner's is added, read-only by default", async () => {
    const changes: BotSandbox[] = [];
    const view = rtl.render(
      <BotAccess
        client={folderClient}
        sandbox={{ mode: "scoped", paths: [] }}
        devices={devices}
        onChange={(s) => changes.push(s)}
      />,
    );
    const q = rtl.within(view.container);
    await rtl.act(async () => {
      rtl.fireEvent.change(q.getByLabelText("Folder"), {
        target: { value: "/home/boky/projects" },
      });
    });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Add folder" }));
    });
    expect(changes).toHaveLength(1);
    expect(changes[0]).toEqual({
      mode: "scoped",
      paths: [{ device: f.vm.id, path: "/home/boky/projects", ro: true }],
    });
  });

  test("the button that removes a folder says which one it removes", () => {
    const html = renderToStaticMarkup(
      <BotAccess
        client={folderClient}
        sandbox={{
          mode: "scoped",
          paths: [{ device: f.vm.id, path: "/home/boky/projects", ro: true }],
        }}
        devices={devices}
        onChange={() => {}}
      />,
    );
    expect(html).toContain(
      `aria-label="Remove /home/boky/projects on ${f.vm.name}"`,
    );
  });

  test("looking at another mode and coming back keeps the folders", async () => {
    /** The section as the editor holds it: the mode it picks is the mode it shows. */
    function Editor() {
      const [sandbox, setSandbox] = useState<BotSandbox>({
        mode: "scoped",
        paths: [{ device: f.vm.id, path: "/home/boky/projects", ro: true }],
      });
      return (
        <BotAccess
          client={folderClient}
          sandbox={sandbox}
          devices={devices}
          onChange={(s) => setSandbox(s)}
        />
      );
    }
    const view = rtl.render(<Editor />);
    const q = rtl.within(view.container);
    // Full access keeps nothing mounted, so the folders are not in the new mode.
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("radio", { name: /Full access/ }));
    });
    expect(q.queryByText("/home/boky/projects")).toBeNull();
    // Coming back to the folder mode finds the list the owner had.
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("radio", { name: /Folders/ }));
    });
    expect(q.getByText("/home/boky/projects")).toBeTruthy();
  });
});

describe("what a change widens", () => {
  test("the host mode and a new folder widen; the same folder read-only does not", () => {
    const sandboxed: BotSandbox = { mode: "sandboxed" };
    expect(wideningSandbox(sandboxed, { mode: "host" }).host).toBe(true);
    const scoped: BotSandbox = {
      mode: "scoped",
      paths: [{ device: f.vm.id, path: "/home/boky/projects", ro: true }],
    };
    expect(wideningSandbox(scoped, scoped).folders).toHaveLength(0);
    // Read-write on a folder that was read-only reaches further.
    expect(
      wideningSandbox(scoped, {
        mode: "scoped",
        paths: [{ device: f.vm.id, path: "/home/boky/projects", ro: false }],
      }).folders,
    ).toHaveLength(1);
    // A folder that wasn't there at all reaches further too.
    expect(
      wideningSandbox(scoped, {
        mode: "scoped",
        paths: [
          { device: f.vm.id, path: "/home/boky/projects", ro: true },
          { device: f.vm.id, path: "/home/boky/notes", ro: true },
        ],
      }).folders,
    ).toHaveLength(1);
  });

  test("a narrower mode widens nothing, and the container plus folders widens", () => {
    // Full access down to folders reaches less, so the owner is not asked (and the Hub
    // does not ask for a sign-in either).
    expect(
      wideningSandbox(
        { mode: "host" },
        {
          mode: "scoped",
          paths: [{ device: f.vm.id, path: "/home/boky/projects", ro: true }],
        },
      ),
    ).toEqual({ host: false, folders: [], mode: false });
    // The container plus folders reaches further than the container alone.
    const wider = wideningSandbox(
      { mode: "sandboxed" },
      {
        mode: "scoped",
        paths: [{ device: f.vm.id, path: "/home/boky/projects", ro: true }],
      },
    );
    expect(wider.mode).toBe(true);
    expect(wider.folders).toHaveLength(1);
  });
});

describe("the confirmation before a bot reaches further", () => {
  test("it names the bot, the model, the device and the paths", () => {
    const html = renderToStaticMarkup(
      <AccessConfirm
        botName="Boss"
        model={{
          providerId: "prv_0123456789ab" as NonNullable<
            Parameters<typeof AccessConfirm>[0]["model"]
          >["providerId"],
          model: "gpt-5",
        }}
        devices={devices}
        allowedDevices={[f.vm.id]}
        sandbox={{ mode: "host" }}
        widening={{ host: true, folders: [], mode: true }}
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );
    expect(html).toContain("Boss");
    expect(html).toContain("gpt-5");
    expect(html).toContain("VM");
    expect(html).toContain("nothing is off limits");
  });

  test("for folders it names the folder, its device and how it is mounted", () => {
    const html = renderToStaticMarkup(
      <AccessConfirm
        botName="Coder"
        devices={devices}
        allowedDevices={[f.vm.id]}
        sandbox={{
          mode: "scoped",
          paths: [{ device: f.vm.id, path: "/home/boky/projects", ro: false }],
        }}
        widening={{
          host: false,
          folders: [
            { device: f.vm.id, path: "/home/boky/projects", ro: false },
          ],
          mode: false,
        }}
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );
    expect(html).toContain("/home/boky/projects");
    expect(html).toContain("read and write");
  });
});
