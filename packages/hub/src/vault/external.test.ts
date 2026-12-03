import { describe, expect, test } from "bun:test";
import { createLogger, silentLogger } from "../log.ts";
import {
  createExternalSecrets,
  isExternalRef,
  parseEnvFile,
  withExternalSecrets,
} from "./external.ts";

const files: Record<string, string> = {
  "/secrets.env":
    '# comment\nOPENAI_KEY=sk-from-file\nexport QUOTED="with spaces"\nBAD LINE\n',
  "/bao-token": "s.token\n",
};
const read = (p: string) => {
  const t = files[p];
  if (t === undefined) throw new Error("ENOENT");
  return t;
};

describe("external secrets (H-19)", () => {
  test("an env file is parsed as KEY=value, with comments, export and quotes", () => {
    const m = parseEnvFile(files["/secrets.env"] ?? "");
    expect(m.get("OPENAI_KEY")).toBe("sk-from-file");
    expect(m.get("QUOTED")).toBe("with spaces");
    expect(m.size).toBe(2);
  });

  test("env refs read the operator's file and BOKY_SECRET_* variables, and nothing else in the environment", async () => {
    const ext = createExternalSecrets({
      config: {
        envFile: "/secrets.env",
        envVars: { BOKY_SECRET_BW: "from-bws" },
      },
      logger: silentLogger,
      readFile: read,
    });
    expect(await ext.load("env:OPENAI_KEY")).toBe("sk-from-file");
    expect(ext.get("env:BOKY_SECRET_BW")).toBe("from-bws");
    // Anything else in the Hub's environment is unreachable by name.
    expect(ext.get("env:BOKY_TOKEN")).toBeNull();
    expect(ext.get("env:PATH")).toBeNull();
    expect(isExternalRef("vlt_ABCDEF")).toBe(false);
  });

  test("bao refs read data.data[field] from KV v2 with the token from its file, and never climb out of the mount", async () => {
    const seen: { url: string; token: string | null }[] = [];
    const ext = createExternalSecrets({
      config: {
        openbao: {
          addr: "https://bao.example",
          tokenFile: "/bao-token",
          mount: "secret",
        },
      },
      logger: silentLogger,
      readFile: read,
      fetch: (async (url: string, init?: RequestInit) => {
        seen.push({
          url,
          token: new Headers(init?.headers).get("X-Vault-Token"),
        });
        if (url.endsWith("/missing"))
          return new Response("{}", { status: 404 });
        return Response.json({
          data: { data: { key: "sk-from-bao" }, metadata: { version: 3 } },
        });
      }) as typeof fetch,
    });
    expect(await ext.load("bao:boky/openai#key")).toBe("sk-from-bao");
    expect(seen[0]).toEqual({
      url: "https://bao.example/v1/secret/data/boky/openai",
      token: "s.token",
    });
    expect(ext.get("bao:boky/openai#key")).toBe("sk-from-bao");
    expect(await ext.load("bao:boky/openai#other")).toBeNull();
    expect(await ext.load("bao:missing#key")).toBeNull();
    expect(isExternalRef("bao:../sys/raw#x")).toBe(false);
    expect(isExternalRef("bao:a//b#x")).toBe(false);
  });

  test("a failed refresh keeps the last good value, so an outage doesn't drop every provider", async () => {
    let up = true;
    const ext = createExternalSecrets({
      config: {
        openbao: {
          addr: "https://bao.example",
          tokenFile: "/bao-token",
          mount: "kv",
        },
      },
      logger: silentLogger,
      readFile: read,
      fetch: (async () => {
        if (!up) throw new Error("down");
        return Response.json({ data: { data: { k: "v1" } } });
      }) as unknown as typeof fetch,
    });
    await ext.load("bao:x#k");
    up = false;
    await ext.refresh();
    expect(ext.get("bao:x#k")).toBe("v1");
  });

  test("the vault key's ref and the Hub's own BOKY_ settings never resolve as a provider key (review M1)", async () => {
    const ext = createExternalSecrets({
      config: {
        envFile: "/hub.env",
        vaultKeyRef: "env:MASTER",
      },
      logger: silentLogger,
      readFile: () => "MASTER=the-master-key\nBOKY_TOKEN=setup-token-123\n",
    });
    expect(ext.get("env:MASTER")).toBeNull();
    expect(await ext.load("env:MASTER")).toBeNull();
    // Even a reused Compose .env doesn't hand out the bootstrap token.
    expect(await ext.load("env:BOKY_TOKEN")).toBeNull();
    expect(await ext.loadVaultKey()).toBe("the-master-key");
  });

  test("a ref whose first fetch failed is retried by refresh (review M2)", async () => {
    let up = false;
    const ext = createExternalSecrets({
      config: {
        openbao: {
          addr: "https://bao.example",
          tokenFile: "/bao-token",
          mount: "kv",
        },
      },
      logger: silentLogger,
      readFile: read,
      fetch: (async () => {
        if (!up) throw new Error("down");
        return Response.json({ data: { data: { k: "v1" } } });
      }) as unknown as typeof fetch,
    });
    await expect(ext.load("bao:x#k")).rejects.toThrow();
    up = true;
    await ext.refresh();
    expect(ext.get("bao:x#k")).toBe("v1");
  });

  test("through the vault, an external ref resolves for the owner only, and deleting it touches nothing", () => {
    const ext = createExternalSecrets({
      config: { envVars: { BOKY_SECRET_X: "secret" } },
      logger: silentLogger,
    });
    const inner = {
      get: (_u: string, _r: string): string | null => "local",
      has: (_u: string, _r: string) => true,
      delete: (_u: string, _r: string) => true,
    };
    const v = withExternalSecrets(inner, ext, "owner");
    expect(v.get("owner", "env:BOKY_SECRET_X")).toBe("secret");
    expect(v.get("member", "env:BOKY_SECRET_X")).toBeNull();
    expect(v.get("member", "vlt_x")).toBe("local");
    expect(v.delete("owner", "env:BOKY_SECRET_X")).toBe(true);
    expect(ext.get("env:BOKY_SECRET_X")).toBe("secret");
  });
});

describe("external secrets: OpenBao answers and tokens (H-19 follow-up)", () => {
  const bao = { addr: "https://bao.example", tokenFile: "/tok", mount: "kv" };

  test("an oversized answer or value is refused, never cached", async () => {
    for (const body of [
      JSON.stringify({ data: { data: { k: "x".repeat(70_000) } } }),
      JSON.stringify({ data: { data: { k: "y".repeat(5000) } } }),
    ]) {
      const ext = createExternalSecrets({
        config: { openbao: bao },
        logger: silentLogger,
        readFile: () => "s.token-0123",
        fetch: (async () => new Response(body)) as unknown as typeof fetch,
      });
      const got = await ext.load("bao:p#k").catch(() => null);
      expect(got).toBeNull();
      expect(ext.get("bao:p#k")).toBeNull();
    }
  });

  test("the OpenBao token is redacted from every log line, and a bad token file is refused without quoting it", async () => {
    const lines: string[] = [];
    const logger = createLogger({ level: "debug", sink: (l) => lines.push(l) });
    const ok = createExternalSecrets({
      config: { openbao: bao },
      logger,
      readFile: () => "s.real-token-0123456789",
      fetch: (async () =>
        Response.json({
          data: { data: { k: "v" } },
        })) as unknown as typeof fetch,
    });
    await ok.load("bao:p#k");
    logger.warn("something echoed", { detail: "s.real-token-0123456789" });
    expect(lines.join("\n")).not.toContain("s.real-token-0123456789");

    const bad = createExternalSecrets({
      config: { openbao: bao },
      logger,
      readFile: () => "s.tok€en-0123",
      fetch: (async () => {
        throw new Error(
          "Header 'x-vault-token' has invalid value: 's.tok€en-0123'",
        );
      }) as unknown as typeof fetch,
    });
    const err = await bad.load("bao:p#k").catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain("tok€en");
  });
});
