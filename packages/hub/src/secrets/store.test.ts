/**
 * H-63: the external secret-store writer. The value goes to OpenBao's KV v2 write API or to
 * `bws secret create` with the Hub's machine credentials, and never comes back in a result,
 * an error or a log line.
 */
import { expect, test } from "bun:test";
import { captureLogs } from "../../testing/testing.ts";
import { createSecretStore } from "./store.ts";

const VALUE = "canary-H63-2b9f1a4c7e0d3f68-secret";
const TOKEN = "hvs.openbao-token-0123456789abcdef";

function store(overrides: {
  openbao?: boolean;
  bitwarden?: boolean;
  fetch?: typeof fetch;
  run?: Parameters<typeof createSecretStore>[0]["run"];
}) {
  const { logger, lines } = captureLogs();
  const readFile = () => `${TOKEN}\n`;
  return {
    lines,
    logger,
    store: createSecretStore({
      ...(overrides.openbao !== false
        ? {
            openbao: {
              addr: "https://bao.example",
              tokenFile: "/run/secrets/bao-token",
              mount: "kv",
            },
          }
        : {}),
      ...(overrides.bitwarden !== false
        ? {
            bitwarden: {
              accessTokenFile: "/run/secrets/bws-token",
              projectId: "project-1",
            },
          }
        : {}),
      ...(overrides.fetch ? { fetch: overrides.fetch } : {}),
      ...(overrides.run ? { run: overrides.run } : {}),
      logger,
      readFile,
    }),
  };
}

test("an OpenBao save POSTs the value to the KV v2 data path with the token", async () => {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  const { store: s } = store({ fetch: fetchImpl });

  const result = await s.save("openbao", "router/admin", VALUE);
  expect(result).toEqual({ ok: true });
  expect(calls).toHaveLength(1);
  const [call] = calls;
  expect(call?.url).toBe("https://bao.example/v1/kv/data/router/admin");
  const headers = call?.init?.headers as Record<string, string>;
  expect(headers["X-Vault-Token"]).toBe(TOKEN);
  expect(JSON.parse(String(call?.init?.body))).toEqual({
    data: { value: VALUE },
    // H-63 review 1: create-only, so an existing path isn't overwritten.
    options: { cas: 0 },
  });
});

test("an OpenBao name that already exists is refused, not overwritten", async () => {
  const fetchImpl = (async () =>
    new Response("check-and-set parameter did not match", {
      status: 400,
    })) as unknown as typeof fetch;
  const { store: s } = store({ fetch: fetchImpl });
  const result = await s.save("openbao", "providers/openrouter", VALUE);
  // H-63 review 4: OpenBao answers 400 for a CAS mismatch and other refusals alike, so the
  // message doesn't claim which. The write still fails, and the name is not overwritten.
  expect(result).toEqual({
    ok: false,
    error: "OpenBao refused the write (it may already exist)",
  });
});

test("a name that would climb out of the OpenBao mount is refused, with no request", async () => {
  let called = false;
  const fetchImpl = (async () => {
    called = true;
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  const { store: s } = store({ fetch: fetchImpl });
  for (const bad of ["../sys/raw", "a/../../b", "/abs", "a//b", ""]) {
    const result = await s.save("openbao", bad, VALUE);
    expect(result.ok).toBe(false);
  }
  expect(called).toBe(false);
});

test("an OpenBao outage is reported without the value or the token", async () => {
  const fetchImpl = (async () => {
    throw new Error(`connection failed with ${VALUE}`);
  }) as unknown as typeof fetch;
  const { store: s, lines } = store({ fetch: fetchImpl });
  const result = await s.save("openbao", "router", VALUE);
  expect(result.ok).toBe(false);
  expect(JSON.stringify(result)).not.toContain(VALUE);
  expect(JSON.stringify(result)).not.toContain(TOKEN);
  expect(lines.join("\n")).not.toContain(VALUE);
  expect(lines.join("\n")).not.toContain(TOKEN);
});

test("the value is registered for redaction for the length of the write", async () => {
  let scrubbed: string | undefined;
  const { logger } = store({});
  const fetchImpl = (async () => {
    scrubbed = logger.scrub(`token=${VALUE}`);
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  const s = createSecretStore({
    openbao: {
      addr: "https://bao.example",
      tokenFile: "/run/secrets/bao-token",
      mount: "kv",
    },
    fetch: fetchImpl,
    readFile: () => TOKEN,
    logger,
  });
  expect(await s.save("openbao", "router", VALUE)).toEqual({ ok: true });
  expect(scrubbed).not.toContain(VALUE);
});

test("a Bitwarden save runs bws secret create with the value and the machine token", async () => {
  let seen:
    | { command: string; args: string[]; env: Record<string, string> }
    | undefined;
  const { store: s } = store({
    run: async (command, args, options) => {
      seen = { command, args, env: options.env };
      return { code: 0 };
    },
  });

  const result = await s.save("bitwarden", "router", VALUE);
  expect(result).toEqual({ ok: true });
  expect(seen?.command).toBe("bws");
  expect(seen?.args).toEqual([
    "secret",
    "create",
    "--",
    "router",
    VALUE,
    "project-1",
  ]);
  expect(seen?.env.BWS_ACCESS_TOKEN).toBe(TOKEN);
});

test("a refused Bitwarden write is reported without the value", async () => {
  const { store: s, lines } = store({
    run: async () => ({ code: 1 }),
  });
  const result = await s.save("bitwarden", "router", VALUE);
  expect(result).toEqual({ ok: false, error: "Bitwarden refused the write" });
  expect(JSON.stringify(result)).not.toContain(VALUE);
  expect(lines.join("\n")).not.toContain(VALUE);
});

test("a timed-out Bitwarden write is reported as uncertain, never as refused", async () => {
  const { store: s, lines } = store({
    run: async () => ({ code: 0, timedOut: true }),
  });
  const result = await s.save("bitwarden", "router", VALUE);
  expect(result).toEqual({
    ok: false,
    error: "the write may or may not have completed",
  });
  expect(JSON.stringify(result)).not.toContain(VALUE);
  expect(lines.join("\n")).not.toContain(VALUE);
});

test("a backend the Hub isn't configured for is refused", async () => {
  const onlyBao = store({ bitwarden: false }).store;
  expect(onlyBao.available("bitwarden")).toBe(false);
  expect(await onlyBao.save("bitwarden", "router", VALUE)).toEqual({
    ok: false,
    error: "Bitwarden is not configured",
  });

  const onlyBws = store({ openbao: false }).store;
  expect(onlyBws.available("openbao")).toBe(false);
  expect((await onlyBws.save("openbao", "router", VALUE)).ok).toBe(false);
});

test("a missing or unusable token answers without touching the network", async () => {
  let called = false;
  const fetchImpl = (async () => {
    called = true;
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  const s = createSecretStore({
    openbao: {
      addr: "https://bao.example",
      tokenFile: "/run/secrets/bao-token",
      mount: "kv",
    },
    fetch: fetchImpl,
    readFile: () => {
      throw new Error("ENOENT");
    },
    logger: captureLogs().logger,
  });
  expect(await s.save("openbao", "router", VALUE)).toEqual({
    ok: false,
    error: "no usable OpenBao token",
  });
  expect(called).toBe(false);
});

test("an oversized value is refused before any write", async () => {
  let called = false;
  const { store: s } = store({
    run: async () => {
      called = true;
      return { code: 0 };
    },
  });
  const result = await s.save("bitwarden", "router", "x".repeat(16 * 1024 + 1));
  expect(result.ok).toBe(false);
  expect(called).toBe(false);
});
