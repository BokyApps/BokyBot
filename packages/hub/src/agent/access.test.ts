/**
 * SB-09: the run prompt states the bot's real access, so a model stops guessing. The
 * mode per device is the effective one (SB-03, INV-26), so the prompt never promises
 * more than the call gets: a shared device or the node's own ceiling
 * narrow it here too.
 */
import { describe, expect, test } from "bun:test";
import type { Bot, DeviceId, UserId } from "@bokybot/protocol";
import { newId } from "@bokybot/protocol";
import { type AccessDevice, accessSection } from "./access.ts";
import type { SandboxMode } from "./sandbox.ts";

const alice = newId("user") as UserId;
const bob = newId("user") as UserId;
const pc = newId("device") as DeviceId;
const laptop = newId("device") as DeviceId;

function bot(
  mode: SandboxMode,
  opts: {
    userId?: UserId;
    visibility?: "personal" | "shared";
    paths?: { device: DeviceId; path: string; ro: boolean }[];
  } = {},
): Pick<Bot, "sandbox" | "visibility" | "userId"> {
  return {
    sandbox:
      mode === "scoped"
        ? { mode: "scoped", paths: opts.paths ?? [] }
        : { mode },
    userId: opts.userId ?? alice,
    visibility: opts.visibility ?? "personal",
  };
}

function device(
  id: DeviceId,
  opts: { ownerId?: UserId; botOnly?: boolean } = {},
): AccessDevice {
  return {
    handle: id === pc ? "pc" : "laptop",
    id,
    ownerId: opts.ownerId ?? alice,
    botOnly: opts.botOnly ?? false,
  };
}

describe("the access section of the run prompt (SB-09)", () => {
  test("a sandboxed bot is told it runs in a container with only /work", () => {
    const text = accessSection({
      bot: bot("sandboxed"),
      userId: alice,
      devices: [device(pc)],
    });
    expect(text).toContain("## Access");
    expect(text).toContain("pc (sandboxed)");
    expect(text).toContain("run in a container");
    expect(text).toContain("`/work`");
    expect(text).not.toContain("full host access");
  });

  test("a scoped bot lists only its folders on that device, with container mount targets", () => {
    const text = accessSection({
      bot: bot("scoped", {
        paths: [
          { device: pc, path: "/srv/projects", ro: true },
          { device: pc, path: "/srv/data", ro: false },
          { device: laptop, path: "/srv/other", ro: true },
        ],
      }),
      userId: alice,
      devices: [device(pc)],
    });
    expect(text).toContain("pc (scoped)");
    expect(text).toContain(
      "`/mnt/1` is the host folder `/srv/projects` (read-only)",
    );
    expect(text).toContain(
      "`/mnt/2` is the host folder `/srv/data` (read-write)",
    );
    expect(text).not.toContain("/srv/other");
    expect(text).not.toContain("full host access");
  });

  test("a host bot runs directly as the device's own user with full host access", () => {
    const text = accessSection({
      bot: bot("host"),
      userId: alice,
      devices: [device(pc)],
    });
    expect(text).toContain("pc (host)");
    expect(text).toContain("that device's own user (the node's user)");
    expect(text).toContain("full host access");
    expect(text).not.toContain("run in a container");
  });

  test("bot-only and regular devices share the same host access description", () => {
    const text = accessSection({
      bot: bot("host"),
      userId: alice,
      devices: [device(pc, { botOnly: true })],
    });
    expect(text).toContain("pc (host)");
    expect(text).toContain("full host access");
    expect(text).not.toContain("asks the user for permission");
  });

  test("another owner's device demotes a host bot into a sandboxed container", () => {
    const text = accessSection({
      bot: bot("host"),
      userId: alice,
      devices: [device(laptop, { ownerId: bob })],
    });
    expect(text).toContain("laptop (sandboxed)");
    expect(text).toContain("not the host: the device belongs to someone else");
    expect(text).not.toContain("full host access");
  });

  test("node ceilings demote a scoped bot in the prompt", () => {
    const text = accessSection({
      bot: bot("scoped", {
        paths: [{ device: pc, path: "/srv/projects", ro: true }],
      }),
      userId: alice,
      devices: [device(pc)],
      ceiling: () => "sandboxed",
    });
    expect(text).toContain("pc (sandboxed)");
    expect(text).toContain("not the host: the device's own policy caps it");
    expect(text).not.toContain("/srv/projects");
  });

  test("shared bots are demoted off the host", () => {
    const text = accessSection({
      bot: bot("host", { visibility: "shared" }),
      userId: alice,
      devices: [device(pc)],
    });
    expect(text).toContain("pc (sandboxed)");
    expect(text).toContain("not the host: this bot is shared");
  });

  test("no device online: no access section at all", () => {
    expect(
      accessSection({ bot: bot("host"), userId: alice, devices: [] }),
    ).toBe("");
  });

  test("every device gets its own line with its own effective mode", () => {
    const text = accessSection({
      bot: bot("host"),
      userId: alice,
      devices: [device(pc), device(laptop, { ownerId: bob })],
    });
    expect(text.split("\n").filter((l) => l.startsWith("- "))).toHaveLength(2);
    expect(text).toContain("pc (host)");
    expect(text).toContain("laptop (sandboxed)");
  });
});
