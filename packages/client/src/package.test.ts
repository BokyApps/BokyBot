/*
 * The package contract: the shipped code runs in a browser (no Bun or Node APIs), the main
 * entry never loads React, and nothing renders or evaluates what the Hub sends.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const dir = import.meta.dir;
const shipped = readdirSync(dir).filter(
  (f) => f.endsWith(".ts") && !f.endsWith(".test.ts"),
);
const source = (file: string) => readFileSync(join(dir, file), "utf8");
/** The code without comments, so a comment that mentions `eval` doesn't trip a check. */
const code = (file: string) =>
  source(file)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");

describe("the shipped code", () => {
  test("lists the files we think it does", () => {
    expect(shipped.sort()).toEqual([
      "approval-confirm.ts",
      "approval-settings.ts",
      "attachments.ts",
      "cache.ts",
      "client.ts",
      "desktop.ts",
      "errors.ts",
      "hub-key.ts",
      "image-canvas.ts",
      "index.ts",
      "live-text.ts",
      "react.ts",
      "store.ts",
      "url.ts",
    ]);
  });

  test("uses no Node or Bun APIs", () => {
    const banned =
      /\bnode:|\bBun\b|\bprocess\.|\bBuffer\b|\brequire\(|__dirname|\bfs\./;
    for (const file of shipped) {
      expect(`${file}: ${banned.exec(code(file))?.[0] ?? "ok"}`).toBe(
        `${file}: ok`,
      );
    }
  });

  test("imports only the protocol package, React (in react.ts only) and itself", () => {
    for (const file of shipped) {
      const specifiers = [...code(file).matchAll(/from\s+"([^"]+)"/g)].map(
        (m) => m[1],
      );
      for (const spec of specifiers) {
        const ok =
          spec === "@bokybot/protocol" ||
          spec?.startsWith("./") ||
          (file === "react.ts" && spec === "react");
        expect(`${file} imports ${spec}: ${ok}`).toBe(
          `${file} imports ${spec}: true`,
        );
      }
    }
  });

  test("never evaluates or renders what the Hub sends", () => {
    const banned =
      /\beval\(|new Function|innerHTML|dangerouslySetInnerHTML|document\.write|insertAdjacentHTML/;
    for (const file of shipped) {
      expect(`${file}: ${banned.exec(code(file))?.[0] ?? "ok"}`).toBe(
        `${file}: ok`,
      );
    }
  });

  test("decodes frames only through the protocol codec", () => {
    const client = code("client.ts");
    expect(client).toContain("decodeFrame(");
    expect(client).toContain("parseInbound(");
    expect(client).toContain("parseResult(");
    // No hand-rolled parsing of anything the Hub sends.
    expect(client).not.toMatch(/JSON\.parse/);
  });

  test("the cache API cannot take a token", () => {
    // Nothing in the cache module so much as names a token: there is nothing to store.
    expect(code("cache.ts")).not.toMatch(/token/i);
  });

  test("the pin holds a fingerprint, not a credential", () => {
    // The Hub's key is public: the pin is a fingerprint and never a secret.
    expect(code("hub-key.ts")).not.toMatch(/token/i);
  });
});

describe("the package entries", () => {
  test("the main entry has no React in it", async () => {
    const main = await import("@bokybot/client");
    expect(main.HubClient).toBeDefined();
    expect(main.createStore).toBeDefined();
    expect((main as Record<string, unknown>).HubProvider).toBeUndefined();
    expect((main as Record<string, unknown>).useMessages).toBeUndefined();
  });

  test("@bokybot/client/react has the hooks", async () => {
    const react = await import("@bokybot/client/react");
    for (const hook of [
      "HubProvider",
      "useHubClient",
      "useConnectionState",
      "useConversations",
      "useMessages",
      "useTrace",
      "useActiveRun",
      "useDevices",
    ]) {
      expect(typeof (react as Record<string, unknown>)[hook]).toBe("function");
    }
  });

  test("React is an optional peer dependency", () => {
    const pkg = JSON.parse(
      readFileSync(join(dir, "..", "package.json"), "utf8"),
    );
    expect(pkg.peerDependencies.react).toBe("^19");
    expect(pkg.peerDependenciesMeta.react.optional).toBe(true);
    expect(pkg.exports["./react"]).toBe("./src/react.ts");
    expect(pkg.dependencies).toEqual({ "@bokybot/protocol": "workspace:*" });
  });
});
