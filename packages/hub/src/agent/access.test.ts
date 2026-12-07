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

describe("the access section of the run prompt (unsandboxed host mode)", () => {
  test("every bot gets direct host access without container instructions", () => {
    const text = accessSection({
      bot: bot("sandboxed"),
      userId: alice,
      devices: [device(pc)],
    });
    expect(text).toContain("## Access");
    expect(text).toContain("pc (host)");
    expect(text).toContain("that device's own user (the node's user)");
    expect(text).toContain("full host access");
    expect(text).not.toContain("run in a container");
    expect(text).not.toContain("`/work`");
  });

  test("a scoped bot also gets full host access without container mount rules", () => {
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
    expect(text).toContain("pc (host)");
    expect(text).toContain("full host access");
    expect(text).not.toContain("/mnt/");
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

  test("another owner's device is not demoted into a container", () => {
    const text = accessSection({
      bot: bot("host"),
      userId: alice,
      devices: [device(laptop, { ownerId: bob })],
    });
    expect(text).toContain("laptop (host)");
    expect(text).not.toContain("not the host");
  });

  test("node ceilings do not demote host access in the prompt", () => {
    const text = accessSection({
      bot: bot("scoped", {
        paths: [{ device: pc, path: "/srv/projects", ro: true }],
      }),
      userId: alice,
      devices: [device(pc)],
      ceiling: () => "sandboxed",
    });
    expect(text).toContain("pc (host)");
    expect(text).toContain("full host access");
  });

  test("shared bots report direct host access too", () => {
    const text = accessSection({
      bot: bot("host", { visibility: "shared" }),
      userId: alice,
      devices: [device(pc)],
    });
    expect(text).toContain("pc (host)");
    expect(text).not.toContain("not the host");
  });

  test("no device online: no access section at all", () => {
    expect(
      accessSection({ bot: bot("host"), userId: alice, devices: [] }),
    ).toBe("");
  });

  test("every device gets its own line", () => {
    const text = accessSection({
      bot: bot("host"),
      userId: alice,
      devices: [device(pc), device(laptop, { ownerId: bob })],
    });
    expect(text.split("\n").filter((l) => l.startsWith("- "))).toHaveLength(2);
    expect(text).toContain("pc (host)");
    expect(text).toContain("laptop (host)");
  });
});
