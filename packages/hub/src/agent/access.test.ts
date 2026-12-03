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
  test("a sandboxed bot is told about the container and its own scratch folder, and no host folder", () => {
    const text = accessSection({
      bot: bot("sandboxed"),
      userId: alice,
      devices: [device(pc)],
    });
    expect(text).toContain("## Access");
    expect(text).toContain("pc (sandboxed)");
    expect(text).toContain("run in a container");
    expect(text).toContain("`/work` is your own scratch folder");
    expect(text).not.toContain("/mnt/");
    expect(text).not.toContain("sudo");
  });

  test("a scoped bot is told every folder it may use and where it lands in the container", () => {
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
    // The other device's folder is not this device's.
    expect(text).not.toContain("/srv/other");
  });

  test("a host bot is told it runs as the node's own user, and that root asks every time", () => {
    const text = accessSection({
      bot: bot("host"),
      userId: alice,
      devices: [device(pc)],
    });
    expect(text).toContain("pc (host)");
    expect(text).toContain("that device's own user (the node's user)");
    expect(text).toContain("including its home folder");
    expect(text).toContain("asks the user for permission every time");
    expect(text).not.toContain("run in a container");
  });

  test("on a bot-only device a root command runs without asking (SB-05)", () => {
    const text = accessSection({
      bot: bot("host"),
      userId: alice,
      devices: [device(pc, { botOnly: true })],
    });
    expect(text).toContain("runs there without asking");
    expect(text).not.toContain("asks the user for permission");
  });

  test("a device the run's user does not own is a container, not the host (T4.24)", () => {
    const text = accessSection({
      bot: bot("host"),
      userId: alice,
      devices: [device(laptop, { ownerId: bob })],
    });
    expect(text).toContain("laptop (sandboxed)");
    expect(text).toContain("not the host: the device belongs to someone else");
    expect(text).not.toContain("the node's own user");
  });

  test("the node's own ceiling caps the prompt too (SB-04, OQ-09)", () => {
    const text = accessSection({
      bot: bot("scoped", {
        paths: [{ device: pc, path: "/srv/projects", ro: true }],
      }),
      userId: alice,
      devices: [device(pc)],
      ceiling: () => "sandboxed",
    });
    expect(text).toContain("pc (sandboxed)");
    expect(text).not.toContain("/srv/projects");
  });

  test("a shared bot is never the host (INV-26)", () => {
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

  test("every device gets its own line", () => {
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
