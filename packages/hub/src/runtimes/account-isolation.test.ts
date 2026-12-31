/** Who owns which harness account, and how a member's CLI is held to its own files. */
import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import type { HarnessView } from "@bokybot/protocol";
import {
  memoryStorage,
  seedTenant,
  T0,
} from "../../testing/storage/testing.ts";
import {
  harnessesForUser,
  isHubOwnersAccount,
  ownsAccount,
} from "./account-access.ts";
import {
  accountDirs,
  checkedAccountHome,
  createAccountHome,
} from "./account-home.ts";
import {
  createAccountIsolation,
  ISOLATION_UNAVAILABLE,
  isolatedSocketParent,
  probeIsolation,
} from "./account-isolation.ts";
import { RuntimeRefused } from "./types.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});

describe("account ownership", () => {
  function setup() {
    const storage = memoryStorage();
    const owner = seedTenant(storage, "owner", "owner").user.id;
    const bob = seedTenant(storage, "bob").user.id;
    const carol = seedTenant(storage, "carol").user.id;
    storage.runtimeAccounts.ensureDefault("codex", T0);
    storage.runtimeAccounts.add("codex", "a-legacy", T0 + 1);
    storage.runtimeAccounts.add("codex", "a-owner", T0 + 2, owner);
    storage.runtimeAccounts.add("codex", "a-bob", T0 + 3, bob);
    storage.runtimeAccounts.add("codex", "a-carol", T0 + 4, carol);
    return { storage, owner, bob, carol };
  }
  const ALL = ["default", "a-legacy", "a-owner", "a-bob", "a-carol"];

  test("each user lists and owns only their own accounts; rows without an owner are the Hub owner's", () => {
    const h = setup();
    for (const [userId, hubOwner, mine] of [
      [h.owner, true, ["default", "a-legacy", "a-owner"]],
      [h.bob, false, ["a-bob"]],
      [h.carol, false, ["a-carol"]],
    ] as const) {
      expect(
        h.storage.runtimeAccounts
          .listForUser("codex", userId, hubOwner)
          .map((a) => a.id),
      ).toEqual([...mine]);
      expect(
        ALL.filter((id) => ownsAccount(h.storage, userId, "codex", id)),
      ).toEqual([...mine]);
      // An account of one harness is not an account of another.
      expect(ownsAccount(h.storage, userId, "grok", "a-bob")).toBe(false);
    }
  });

  test("Hub-wide work such as approvals only ever finds the Hub owner's accounts", () => {
    const h = setup();
    expect(
      [...ALL, "a-unknown"].filter((id) =>
        isHubOwnersAccount(h.storage, "codex", id),
      ),
    ).toEqual(["default", "a-legacy", "a-owner"]);
  });

  test("a disabled user owns nothing", () => {
    const h = setup();
    h.storage.users.update(h.bob, { disabled: true });
    expect(ownsAccount(h.storage, h.bob, "codex", "a-bob")).toBe(false);
  });

  test("a member's view of the scan holds no one else's account, email, path or sign-in state", () => {
    const h = setup();
    const row = {
      id: "codex",
      found: "managed",
      path: "/srv/hub/codex",
      version: "1.0.0",
      tooOld: false,
      signIn: "signed-in",
      account: "owner@example.com",
      mode: "subscription",
      adapter: "ready",
      accounts: ALL.map((id) => ({
        id,
        label: id,
        email: `${id}@example.com`,
        createdAt: T0,
        ready: true,
        refused: false,
        signIn: "signed-in",
      })),
    } as HarnessView;
    const [seen] = harnessesForUser(h.storage, h.bob, [row]);
    expect(seen?.accounts?.map((a) => a.id)).toEqual(["a-bob"]);
    expect(seen?.signIn).toBe("unknown");
    expect(JSON.stringify(seen)).not.toMatch(
      /owner@example|\/srv\/hub|a-carol|a-owner|a-legacy/,
    );
    // The Hub owner has no way into a member's account either.
    const [owners] = harnessesForUser(h.storage, h.owner, [row]);
    expect(owners?.accounts?.map((a) => a.id)).toEqual([
      "default",
      "a-legacy",
      "a-owner",
    ]);
  });
});

describe("process isolation", () => {
  async function setup(options: { bwrap?: boolean } = {}) {
    // Not under the system temp folder, which the sandbox replaces as a whole.
    const root = realpathSync(mkdtempSync(join(homedir(), ".boky-iso-")));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const dataDir = join(root, "data");
    const cli = join(root, "cli");
    writeFileSync(cli, "#!/bin/sh\n", { mode: 0o755 });
    for (const id of ["a-bob", "a-owner"])
      await createAccountHome(dataDir, "codex", id);
    const workspace = join(dataDir, "bots", "bot_1", "workspace");
    mkdirSync(workspace, { recursive: true });
    const isolation = createAccountIsolation({
      dataDir,
      restricted: (_id, accountId) => accountId === "a-bob",
      probe: () =>
        options.bwrap === false
          ? undefined
          : { path: "/usr/bin/bwrap", proc: "proc" },
    });
    const home = (id: string) => accountDirs(dataDir, "codex", id).home;
    return { dataDir, cli, workspace, isolation, home };
  }
  /** Where `flag path…` starts in the argv, or -1. */
  const at = (argv: readonly string[], ...want: string[]) =>
    argv.findIndex((_, i) => want.every((w, n) => argv[i + n] === w));

  test("each account home is a folder of its own that only the Hub's user can open", async () => {
    const h = await setup();
    expect(h.home("a-bob")).not.toBe(h.home("a-owner"));
    expect(statSync(h.home("a-bob")).mode & 0o777).toBe(0o700);
  });

  test("a member's CLI sees its own account and bot folder, with the rest of the Hub's data hidden first", async () => {
    const h = await setup();
    const argv = h.isolation.wrap(
      [h.cli, "exec"],
      { HOME: h.home("a-bob") },
      h.workspace,
    );
    expect(argv[0]).toBe("/usr/bin/bwrap");
    expect(argv.slice(-3)).toEqual(["--", h.cli, "exec"]);
    const hidden = at(argv, "--tmpfs", h.dataDir);
    const account = join(h.dataDir, "runtimes", "codex", "accounts", "a-bob");
    expect(hidden).toBeGreaterThan(0);
    expect(at(argv, "--bind", account, account)).toBeGreaterThan(hidden);
    expect(at(argv, "--bind", h.workspace, h.workspace)).toBeGreaterThan(
      hidden,
    );
    expect(argv.join(" ")).not.toContain("a-owner");
    expect(argv).toContain("--unshare-pid");
  });

  test("the Hub owner's CLI starts as before, and a member's never starts unisolated", async () => {
    const h = await setup({ bwrap: false });
    expect(h.isolation.available()).toBe(false);
    expect(h.isolation.wrap([h.cli], { HOME: h.home("a-owner") })).toEqual([
      h.cli,
    ]);
    expect(() => h.isolation.wrap([h.cli], { HOME: h.home("a-bob") })).toThrow(
      ISOLATION_UNAVAILABLE,
    );
  });

  test("a working folder elsewhere in the Hub's data, or a CLI kept in another account, is refused", async () => {
    const h = await setup();
    const env = { HOME: h.home("a-bob") };
    expect(() => h.isolation.wrap([h.cli], env, h.home("a-owner"))).toThrow(
      RuntimeRefused,
    );
    const planted = join(h.home("a-owner"), "cli");
    writeFileSync(planted, "#!/bin/sh\n", { mode: 0o755 });
    expect(() => h.isolation.wrap([planted], env)).toThrow(RuntimeRefused);
  });

  test("an account folder swapped for a link to another's is refused, and links out of a home are dropped", async () => {
    const h = await setup();
    const link = join(h.home("a-bob"), "skills");
    symlinkSync(h.home("a-owner"), link);
    await checkedAccountHome(h.dataDir, "codex", "a-bob");
    expect(() => statSync(link)).toThrow();

    const account = join(h.dataDir, "runtimes", "codex", "accounts", "a-bob");
    rmSync(account, { recursive: true });
    symlinkSync(join(account, "..", "a-owner"), account);
    await expect(
      checkedAccountHome(h.dataDir, "codex", "a-bob"),
    ).rejects.toThrow();
    expect(() => h.isolation.wrap([h.cli], { HOME: h.home("a-bob") })).toThrow(
      RuntimeRefused,
    );
  });

  const realBwrap = probeIsolation();
  test.skipIf(!realBwrap)(
    "real bubblewrap hides hub.db, vault.key, and owner accounts while allowing workspace writes and MCP Unix sockets",
    async () => {
      if (!realBwrap) return;
      for (const procMode of [realBwrap.proc, "tmpfs"] as const) {
        const root = realpathSync(mkdtempSync(join(homedir(), ".boky-bwrap-")));
        const dataDir = join(root, "data");
        const botDir = isolatedSocketParent(dataDir, "bot_member1");
        const ws = join(botDir, "workspace");
        const ownerDir = join(
          dataDir,
          "runtimes",
          "codex",
          "accounts",
          "default",
        );
        mkdirSync(ws, { recursive: true });
        mkdirSync(ownerDir, { recursive: true });
        writeFileSync(join(dataDir, "hub.db"), "SECRET_DB");
        writeFileSync(join(dataDir, "vault.key"), "SECRET_KEY");
        writeFileSync(join(ownerDir, "auth.json"), "SECRET_OWNER");
        await createAccountHome(dataDir, "codex", "a-bob");
        const memberHome = accountDirs(dataDir, "codex", "a-bob").home;
        writeFileSync(join(memberHome, "member.txt"), "MEMBER_OK");

        const sockPath = join(botDir, "mcp.sock");
        const srv = createServer((c) => {
          c.write("HUB_MCP_PONG\n");
          c.end();
        });
        await new Promise<void>((res) => srv.listen(sockPath, res));
        try {
          const isolation = createAccountIsolation({
            dataDir,
            restricted: (_id, accountId) => accountId !== "default",
            probe: () => ({ path: realBwrap.path, proc: procMode }),
          });
          const env = { ...process.env, HOME: memberHome };
          const script = [
            'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
            'import { connect } from "node:net";',
            `const db = existsSync(${JSON.stringify(join(dataDir, "hub.db"))});`,
            `const key = existsSync(${JSON.stringify(join(dataDir, "vault.key"))});`,
            `const owner = existsSync(${JSON.stringify(join(ownerDir, "auth.json"))});`,
            `const mine = readFileSync(${JSON.stringify(join(memberHome, "member.txt"))}, "utf8");`,
            `writeFileSync(${JSON.stringify(join(ws, "ok.txt"))}, "ok");`,
            "let parentCode = 'writable';",
            `try { writeFileSync(${JSON.stringify(join(botDir, "escape.txt"))}, "no"); } catch (e) { parentCode = e.code; }`,
            `const sock = await new Promise((r) => { const s = connect(${JSON.stringify(sockPath)}); s.on("data", (d) => { r(d.toString().trim()); s.end(); }); s.on("error", (e) => r("ERR:" + e.code)); });`,
            "console.log(JSON.stringify({ db, key, owner, mine, parentCode, sock }));",
          ].join("\n");
          const argv = isolation.wrap(
            [process.execPath, "-e", script],
            env,
            ws,
          );
          const child = Bun.spawn(argv, {
            env,
            stdout: "pipe",
            stderr: "pipe",
          });
          const [out, err, code] = await Promise.all([
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
            child.exited,
          ]);
          expect(err).toBe("");
          expect(code).toBe(0);
          expect(JSON.parse(out.trim())).toEqual({
            db: false,
            key: false,
            owner: false,
            mine: "MEMBER_OK",
            parentCode: "EROFS",
            sock: "HUB_MCP_PONG",
          });
        } finally {
          srv.close();
          rmSync(root, { recursive: true, force: true });
        }
      }
    },
  );
});
