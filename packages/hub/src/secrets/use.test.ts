import { describe, expect, test } from "bun:test";
import {
  type Bot,
  type DeviceId,
  ErrorCode,
  hashArgs,
  newId,
  RpcError,
  type SecretUse,
  type UserId,
} from "@bokybot/protocol";
import { memoryStorage, seedTenant } from "../../testing/storage/testing.ts";
import { captureLogs } from "../../testing/testing.ts";
import type { Authorization, CallToAuthorize } from "../agent/loop.ts";
import type { PinnedInit } from "../net/egress.ts";
import { type ToolCallRequest, ToolRouteError } from "../nodes/router.ts";
import type { HubTool } from "../tools/types.ts";
import {
  createSecretUses,
  type ProviderFromSecret,
  SECRET_ADD_PROVIDER_TOOL,
  SECRET_HTTP_REQUEST_TOOL,
  SECRET_WRITE_FILE_TOOL,
} from "./index.ts";

const HANDLE = `vlt_${"0".repeat(26)}`;
const VALUE = "short-pw";

function setup(
  use: SecretUse,
  opts: {
    decision?: Authorization;
    addProvider?: () => Promise<{ name: string }>;
    route?: () => never;
    /** The value `reveal` returns; default {@link VALUE}. */
    value?: string;
    /**
     * The bot's own sandbox (SB-03b). Default `host`: a secret file lands on the host,
     * where the owner's tooling reads it. A confined bot may only write it into a folder
     * of its own that it may write in.
     */
    sandbox?: Bot["sandbox"];
  } = {},
) {
  const storage = memoryStorage();
  const alice = seedTenant(storage, "alice", "owner");
  // SB-03b: the confinement judges the write, so the bot's own mode is part of the test.
  const bot: Bot = { ...alice.bot, sandbox: opts.sandbox ?? { mode: "host" } };
  const { logger } = captureLogs();
  const secret = opts.value ?? VALUE;
  const reveals: SecretUse[] = [];
  const asked: CallToAuthorize[] = [];
  const added: ProviderFromSecret[] = [];
  const routed: ToolCallRequest[] = [];
  /** What `beforeDispatch` sent instead of the plain call (SB-03b's confinement). */
  const rewrites: unknown[] = [];
  const fetched: { url: string; init: PinnedInit }[] = [];
  const tools = createSecretUses({
    secrets: {
      boundUse: (_u, h) => (h === HANDLE ? use : null),
      // H-61's binding, reduced: the same kind and host or path opens it.
      reveal: (_u, h, u) => {
        reveals.push(u);
        return h === HANDLE && JSON.stringify(u) === JSON.stringify(use)
          ? secret
          : null;
      },
    },
    // SV-05's Vault branch has its own suite (`use-vault.test.ts`): here a vault handle
    // opens nothing, so these tests keep exercising H-61's binding alone.
    vaultItems: {
      resolveForBot: () => ({ error: "no vault item" }),
      bindHost: () => false,
    },
    addProvider: async (_u, input) => {
      added.push(input);
      return opts.addProvider ? opts.addProvider() : { name: input.name };
    },
    alwaysAsk: async (call) => {
      asked.push(call);
      return (
        opts.decision ?? { decision: "allow", approvalId: newId("approval") }
      );
    },
    router: {
      call: async (req) => {
        routed.push(req);
        if (opts.route) opts.route();
        const callId = req.callId ?? newId("toolCall");
        const deviceId = req.deviceId as DeviceId;
        const rewrite = await req.beforeDispatch?.({
          callId,
          deviceId,
          ownerId: req.userId,
          tool: req.tool,
          risk: req.risk,
          issuedAt: 0,
          expiresAt: 0,
          timeoutMs: 1,
        });
        if (rewrite) rewrites.push(rewrite);
        return {
          callId,
          deviceId,
          status: "ok",
          output: `wrote ${secret}`,
          truncated: false,
          durationMs: 1,
        };
      },
    },
    audit: storage.audit,
    fetch: async (url, init) => {
      fetched.push({ url, init });
      return new Response(`you sent ${secret}`);
    },
    lookup: async () => ["93.184.216.34"],
    logger,
  });
  const byName = new Map(tools.tools.map((t) => [t.def.spec.name, t]));
  const run = (
    name: string,
    args: Record<string, unknown>,
    over: {
      userId?: UserId;
      unattended?: boolean;
      allowedDevices?: "all" | DeviceId[];
    } = {},
  ) =>
    (byName.get(name) as HubTool).run(args, {
      userId: over.userId ?? alice.user.id,
      bot,
      runId: alice.run.id,
      callId: newId("toolCall"),
      conversationId: alice.conversation.id,
      tainted: false,
      signal: new AbortController().signal,
      ...(over.unattended !== undefined ? { unattended: over.unattended } : {}),
      ...(over.allowedDevices !== undefined
        ? { allowedDevices: over.allowedDevices }
        : {}),
    });
  return {
    storage,
    alice,
    bot,
    run,
    reveals,
    asked,
    added,
    routed,
    rewrites,
    fetched,
  };
}

describe("secret_add_provider (H-62)", () => {
  const PROVIDER: SecretUse = { kind: "provider", host: "llm.example.com" };
  const args = (baseUrl: string) => ({
    handle: HANDLE,
    name: "Mine",
    kind: "openai-compatible",
    baseUrl,
  });

  test("adds the provider with the stored key when the base URL is on the bound host; the model sees no key", async () => {
    const h = setup(PROVIDER);
    const out = await h.run(
      SECRET_ADD_PROVIDER_TOOL,
      args("https://llm.example.com/v1"),
    );
    expect(out.status).toBe("ok");
    expect(out.output).not.toContain(VALUE);
    expect(h.added[0]?.apiKey).toBe(VALUE);
  });

  test("another host, or plain http to the same one, adds nothing", async () => {
    const h = setup(PROVIDER);
    const other = await h.run(
      SECRET_ADD_PROVIDER_TOOL,
      args("https://llm.example.com.attacker.example/v1"),
    );
    const plain = await h.run(
      SECRET_ADD_PROVIDER_TOOL,
      args("http://llm.example.com/v1"),
    );
    expect(other.error?.code).toBe("bound_elsewhere");
    expect(plain.error?.code).toBe("invalid_args");
    expect(h.added).toHaveLength(0);
  });

  test("the provider path's refusal reaches the model by its message, never with the key", async () => {
    const h = setup(PROVIDER, {
      addProvider: async () => {
        throw new RpcError(ErrorCode.Forbidden, "only the Hub's owner can");
      },
    });
    const out = await h.run(
      SECRET_ADD_PROVIDER_TOOL,
      args("https://llm.example.com/v1"),
    );
    expect(out.error?.code).toBe("add_failed");
    expect(out.output).toContain("only the Hub's owner can");
    expect(out.output).not.toContain(VALUE);
  });
});

describe("secret_http_request (H-62)", () => {
  const HTTP: SecretUse = { kind: "http", host: "api.example.com:8443" };
  const call = (args: Record<string, unknown>) => ({
    handle: HANDLE,
    method: "POST",
    path: "/v1/x",
    ...args,
  });

  test("puts the value after a prefix in the named header, on the bound host and port, and scrubs a short value's echo", async () => {
    const h = setup(HTTP);
    const out = await h.run(
      SECRET_HTTP_REQUEST_TOOL,
      call({ header: "Authorization", prefix: "Bearer " }),
    );
    expect(out.status).toBe("ok");
    expect(h.fetched[0]?.url).toBe("https://api.example.com:8443/v1/x");
    expect(h.fetched[0]?.init.headers.Authorization).toBe(`Bearer ${VALUE}`);
    expect(h.fetched[0]?.init.redirect).toBe("manual");
    expect(out.output).not.toContain(VALUE);
  });

  test("puts the value where the body says, with the content type asked for", async () => {
    const h = setup(HTTP);
    await h.run(
      SECRET_HTTP_REQUEST_TOOL,
      call({ body: '{"token":"{{secret}}"}', contentType: "application/json" }),
    );
    expect(h.fetched[0]?.init.body).toBe(`{"token":"${VALUE}"}`);
    expect(h.fetched[0]?.init.headers["content-type"]).toBe(
      "application/json; charset=utf-8",
    );
  });

  test("a JSON or form body escapes the value, so a quote or a plus can't break the request (H-62 review)", async () => {
    const raw = 'a"b+c\\d';
    const json = setup(HTTP, { value: raw });
    await json.run(
      SECRET_HTTP_REQUEST_TOOL,
      call({ body: '{"token":"{{secret}}"}', contentType: "application/json" }),
    );
    expect(json.fetched[0]?.init.body).toBe(`{"token":${JSON.stringify(raw)}}`);
    const form = setup(HTTP, { value: raw });
    await form.run(
      SECRET_HTTP_REQUEST_TOOL,
      call({
        body: "token={{secret}}",
        contentType: "application/x-www-form-urlencoded",
      }),
    );
    expect(form.fetched[0]?.init.body).toBe(`token=${encodeURIComponent(raw)}`);
  });

  test("a GET with a body is refused before anything is sent (H-62 review)", async () => {
    const h = setup(HTTP);
    const out = await h.run(
      SECRET_HTTP_REQUEST_TOOL,
      call({ method: "GET", body: "token={{secret}}" }),
    );
    expect(out.error?.code).toBe("invalid_args");
    expect(h.fetched).toHaveLength(0);
    expect(h.reveals).toHaveLength(0);
  });

  test("a framing header, a control character in the path, or nowhere to put the value sends nothing", async () => {
    const h = setup(HTTP);
    for (const args of [
      call({ header: "Host" }),
      call({ header: "Content-Length" }),
      call({ header: "X-Key", path: "/x\r\nX-Evil: 1" }),
      call({ header: "X-Key", path: "https://attacker.example/" }),
      call({}),
    ]) {
      const out = await h.run(SECRET_HTTP_REQUEST_TOOL, args);
      expect(out.error?.code).toBe("invalid_args");
    }
    expect(h.fetched).toHaveLength(0);
    expect(h.reveals).toHaveLength(0);
  });
});

describe("secret_write_file (H-62)", () => {
  const FILE: SecretUse = {
    kind: "file",
    deviceId: newId("device"),
    path: "~/.config/app/token",
  };
  const write = { handle: HANDLE, path: FILE.kind === "file" ? FILE.path : "" };

  test("asks about the bound device with the handle only, then writes the value there and audits the approval", async () => {
    const h = setup(FILE);
    const out = await h.run(SECRET_WRITE_FILE_TOOL, write);
    expect(out.status).toBe("ok");
    expect(out.output).not.toContain(VALUE);
    expect(h.asked[0]?.args).toEqual(write);
    expect(h.asked[0]?.risk).toBe("write");
    expect(h.asked[0]?.deviceId).toBe(
      FILE.kind === "file" ? FILE.deviceId : ("" as DeviceId),
    );
    expect(h.routed[0]?.args).toEqual({ path: write.path, content: VALUE });
    expect(h.routed[0]?.callId).toBe(h.asked[0]?.callId as never);
    const row = h.storage.audit
      .list(h.alice.user.id)
      .find((r) => r.kind === "secret.write");
    expect(row?.tool).toBe(SECRET_WRITE_FILE_TOOL);
    expect(row?.argsHash).toBe(await hashArgs(write));
    expect(row?.decision).toBe("approved");
    expect(row?.status).toBe("ok");
  });

  test("the value isn't read from the vault until a person approved, and a denial is audited too", async () => {
    const denied = {
      decision: "deny" as const,
      reason: "the user denied it",
      approvalId: newId("approval"),
    };
    const h = setup(FILE, { decision: denied });
    const out = await h.run(SECRET_WRITE_FILE_TOOL, write);
    expect(out.error?.code).toBe("denied");
    expect(h.reveals).toHaveLength(0);
    expect(h.routed).toHaveLength(0);
    // INV-20: the denial leaves its own closed row, naming the decision and the approval.
    const rows = h.storage.audit.list(h.alice.user.id);
    const refused = rows.find((r) => r.kind === "tool.denied");
    expect(refused?.tool).toBe(SECRET_WRITE_FILE_TOOL);
    expect(refused?.decision).toBe("deny");
    expect(refused?.approvalId).toBe(denied.approvalId);
    expect(refused?.status).toBe("denied");
  });

  test("another path, or a routine's run, asks nobody and writes nothing", async () => {
    const h = setup(FILE);
    const other = await h.run(SECRET_WRITE_FILE_TOOL, {
      handle: HANDLE,
      path: "/etc/passwd",
    });
    const routine = await h.run(SECRET_WRITE_FILE_TOOL, write, {
      unattended: true,
    });
    expect(other.error?.code).toBe("bound_elsewhere");
    expect(routine.error?.code).toBe("refused_unattended");
    expect(h.asked).toHaveLength(0);
    expect(h.routed).toHaveLength(0);
  });

  test("a sandboxed bot's write is refused before it reaches the device, and the audit says so (SB-03b)", async () => {
    const h = setup(FILE, { sandbox: { mode: "sandboxed" } });
    const out = await h.run(SECRET_WRITE_FILE_TOOL, write);
    // The approval is not the boundary: the bot has no host folder to write in.
    expect(out.error?.code).toBe("sandbox_confined");
    expect(out.output).not.toContain(VALUE);
    expect(h.rewrites).toHaveLength(0);
    const row = h.storage.audit
      .list(h.alice.user.id)
      .find((r) => r.kind === "secret.write");
    expect(row?.status).toBe("sandbox_confined");
    expect(row?.detail).toEqual({ sandboxMode: "sandboxed" });
  });

  test("a scoped bot writes only inside a folder of its own it may write in, and the call carries the confinement (SB-03b)", async () => {
    const deviceId = FILE.kind === "file" ? FILE.deviceId : ("" as DeviceId);
    const inside: SecretUse = {
      kind: "file",
      deviceId,
      path: "/srv/app/.env",
    };
    const sandbox: Bot["sandbox"] = {
      mode: "scoped",
      paths: [
        { device: deviceId, path: "/srv/app", ro: false },
        { device: deviceId, path: "/srv/app/readonly", ro: true },
        { device: deviceId, path: "/srv/docs", ro: true },
      ],
    };
    const ok = setup(inside, { sandbox });
    const out = await ok.run(SECRET_WRITE_FILE_TOOL, {
      handle: HANDLE,
      path: "/srv/app/.env",
    });
    expect(out.status).toBe("ok");
    expect(ok.rewrites).toEqual([
      {
        tool: "files_write",
        args: { path: "/srv/app/.env", content: VALUE },
        sandbox: {
          bot: ok.bot.id,
          roots: [
            { path: "/srv/app", ro: false },
            { path: "/srv/app/readonly", ro: true },
            { path: "/srv/docs", ro: true },
          ],
        },
      },
    ]);
    // A read-only folder (including nested inside a rw root), a lookalike sibling and a path
    // outside every folder are each refused, even though the secret is bound to that path and
    // a person approved it.
    for (const path of [
      "/srv/app/readonly/.env",
      "/srv/docs/.env",
      "/srv/app-old/.env",
      "/etc/token",
    ]) {
      const h = setup({ kind: "file", deviceId, path }, { sandbox });
      const refused = await h.run(SECRET_WRITE_FILE_TOOL, {
        handle: HANDLE,
        path,
      });
      expect(refused.error?.code).toBe("sandbox_confined");
      expect(h.rewrites).toHaveLength(0);
    }
  });

  test("a device that went offline is reported by the router's code", async () => {
    const h = setup(FILE, {
      route: () => {
        throw new ToolRouteError("device_offline");
      },
    });
    const out = await h.run(SECRET_WRITE_FILE_TOOL, write);
    expect(out.error?.code).toBe("device_offline");
  });

  test("run-scoped allowedDevices confines secret_write_file over bot defaults (INV-12, INV-16)", async () => {
    const h = setup(FILE);
    await h.run(SECRET_WRITE_FILE_TOOL, write, { allowedDevices: [] });
    expect(h.routed[0]?.allowedDevices).toEqual([]);
  });
});
