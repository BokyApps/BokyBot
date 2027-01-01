/**
 * PR-34 (threat model §7.4): no schema field holds a raw secret, except the auth and
 * pairing handshakes. Secrets live in the Hub's vault and are referenced by `secretRef`.
 */
import { describe, expect, test } from "bun:test";
import { toJSONSchema } from "zod";
import {
  Approval,
  Bot,
  ClientToHub,
  Conversation,
  Device,
  Event,
  HubToClient,
  HubToNode,
  Message,
  type MethodTable,
  NodeToHub,
  Provider,
  Routine,
  Run,
  SecretRequest,
  TraceStep,
  User,
} from "./index.ts";

describe("no raw secrets in the contract (PR-34)", () => {
  const SECRET_NAME =
    /^(token|secret|client_?secret|password|sudo_?password|passphrase|api_?key|private_?key|access_?token|refresh_?token|session_?token|cookie|pairing_?code)$/i;
  // The only places a raw credential may cross the wire: the auth handshakes, and a user
  // handing the Hub a provider key (H-16) or a secret a bot asked for (P-08), which go
  // straight into the vault and are never sent back (ProviderView has `hasKey` only, a
  // SecretRequest no value at all). Logged in docs/security/decisions.md.
  const ALLOWED = new Set([
    "NodeToHub node.auth params .token",
    "ClientToHub client.auth params .token",
    "ClientToHub provider.add params .apiKey",
    "ClientToHub provider.update params .apiKey",
    // P-08: a secret the bot asked for, typed into the masked card; straight into the vault.
    "ClientToHub secret.submit params .secret",
    // OB-92: a sudo password from the secure card, sent once to the node that types it into
    // that sudo. Never in a row, event or log; `tests/security/terminal-password.test.ts`.
    "HubToNode terminal.secret params .secret",
    // OB-95: a run-scoped sudo password, sent out-of-band on host `shell` / `terminal_*`
    // calls only to a node advertising `shell.sudo`. Never in args, rows, events or logs;
    // `tests/security/run-sudo.test.ts`.
    "HubToNode tool.call params .secret",
    // SV-01: a vault item's values, typed into Settings or a chat card, or shown to their
    // owner after step-up. Never in an item, an event or the log; `vault.test.ts` pins
    // every place `VaultValues` (key, card number, passkey key too) may appear.
    "ClientToHub secret.submit params .password",
    "ClientToHub vault.add params .password",
    "ClientToHub vault.update params .password",
    "ClientToHub vault.reveal result .password",
    "ClientToHub secret.submit params .sudoPassword",
    "ClientToHub vault.add params .sudoPassword",
    "ClientToHub vault.update params .sudoPassword",
    "ClientToHub vault.reveal result .sudoPassword",
    "ClientToHub vault.ssh.generate params .sudoPassword",
    "ClientToHub secret.submit params .privateKey",
    "ClientToHub secret.submit params .passphrase",
    "ClientToHub vault.add params .privateKey",
    "ClientToHub vault.add params .passphrase",
    "ClientToHub vault.update params .privateKey",
    "ClientToHub vault.update params .passphrase",
    "ClientToHub vault.reveal result .privateKey",
    "ClientToHub vault.reveal result .passphrase",
    // CN-09: the optional Composio connector's project key, typed once into Settings and
    // put straight into the vault bound to `backend.composio.dev`. No view, event, result
    // or log carries it; `connectors/composio.test.ts` and the abuse cases pin that.
    "ClientToHub composio.connect params .apiKey",
    // BE-01: one AgentMail key, typed once into Bot settings → Email and put straight into
    // the vault bound to `api.agentmail.to`/`ws.agentmail.to`. No view, event, result or
    // log carries it; `connectors/agentmail.test.ts` and the abuse cases pin that.
    "ClientToHub agentmail.connect params .apiKey",
    // Purelymail bot email app password typed in Bot settings → Email; stored in the Secret
    // Vault bound to that inbox's inbound and SMTP hosts and never returned on views.
    "ClientToHub botEmail.purelymail.test params .password",
    "ClientToHub botEmail.purelymail.connect params .password",
    "ClientToHub botEmail.purelymail.update params .password",
    // CN-01a: a remote MCP server's token, typed once into Settings and put straight into
    // the vault bound to exactly that server's host. No view, event, result or log carries
    // it; `connectors/mcp.test.ts` and its abuse cases pin that.
    "ClientToHub mcpServer.add params .token",
    // Static confidential OAuth client secret for remote MCP servers (e.g. Google Workspace
    // MCP). Sealed straight into the Secret Vault; never returned on views, events or logs.
    "ClientToHub mcpServer.add params .clientSecret",
    "ClientToHub mcpServer.signIn params .clientSecret",
    "ClientToHub mcpServer.googleOAuthSet params .clientSecret",
    // GitHub / Forgejo account personal access tokens typed in Settings; stored in the
    // Secret Vault and never returned on views or events.
    "ClientToHub git.account.add params .token",
    "ClientToHub git.account.update params .token",
    // External Bot Bridge: the app's bearer token, shown to its owner once when made or
    // rotated. The Hub stores only its SHA-256; no view, event or log carries it again.
    "ClientToHub bridge.create result .token",
    "ClientToHub bridge.rotateToken result .token",
    // Per-Bot Messaging Gateways: write-only platform access tokens (Matrix/ntfy) sent
    // only on create/rotate/test and sealed straight into Vault; never returned on views.
    "ClientToHub gateway.create params .accessToken",
    "ClientToHub gateway.rotateCredentials params .accessToken",
    "ClientToHub gateway.test params .accessToken",
  ]);

  function walk(schema: unknown, at: string, out: string[]) {
    if (!schema || typeof schema !== "object") return;
    const s = schema as Record<string, unknown>;
    for (const key of ["properties", "$defs", "definitions"]) {
      const props = s[key] as Record<string, unknown> | undefined;
      if (props && typeof props === "object") {
        for (const [name, sub] of Object.entries(props)) {
          if (key === "properties" && SECRET_NAME.test(name))
            out.push(`${at} .${name}`);
          walk(sub, at, out);
        }
      }
    }
    for (const key of [
      "items",
      "additionalProperties",
      "anyOf",
      "oneOf",
      "allOf",
    ]) {
      const v = s[key];
      if (Array.isArray(v)) for (const sub of v) walk(sub, at, out);
      else walk(v, at, out);
    }
  }

  test("only the auth and pairing handshakes carry a raw credential", () => {
    const found: string[] = [];
    const domain = {
      User,
      Device,
      Provider,
      Bot,
      Conversation,
      Message,
      Run,
      TraceStep,
      Approval,
      Routine,
      SecretRequest,
      Event,
    };
    for (const [n, schema] of Object.entries(domain)) {
      walk(
        toJSONSchema(schema, { io: "input", unrepresentable: "any" }),
        n,
        found,
      );
    }
    const tables: Record<string, MethodTable> = {
      NodeToHub,
      HubToNode,
      ClientToHub,
      HubToClient,
    };
    for (const [tn, table] of Object.entries(tables)) {
      for (const [m, def] of Object.entries(table)) {
        walk(
          toJSONSchema(def.params, { io: "input", unrepresentable: "any" }),
          `${tn} ${m} params`,
          found,
        );
        if (def.kind === "request") {
          walk(
            toJSONSchema(def.result, { io: "output", unrepresentable: "any" }),
            `${tn} ${m} result`,
            found,
          );
        }
      }
    }
    expect(found.filter((x) => !ALLOWED.has(x))).toEqual([]);
    expect([...new Set(found)].sort()).toEqual([...ALLOWED].sort());
  });
});
