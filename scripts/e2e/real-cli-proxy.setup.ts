/**
 * Protocol setup for `scripts/e2e/real-cli-proxy.sh` (H-18b): the typed-client parts of the
 * manual real-CLI run — add the owner's provider, join a device with the real pairing flow,
 * and mint the per-device proxy token a `coding_cli auth:"proxy"` call would mint. The shell
 * script owns the Hub's lifecycle and the CLI runs; this file is headless setup only.
 *
 * It reads the Hub URL and the owner's session cookie from the environment (the script
 * creates the first admin with `curl`), and the provider endpoint and key from `OPENCODE_GO_BASE_URL`
 * and `OPENCODE_GO_API_KEY`. Neither secret is ever echoed or logged: the session cookie goes
 * out only in this process's WebSocket upgrade, and the key only into `provider.add`. It
 * prints the provider id and the proxy token on stdout (nothing else — progress goes to
 * stderr), so the caller can capture them without a file. The token is short-lived and dies
 * with the run. It also writes the two CLIs' proxy env and argv to `${BOKY_E2E_TARGETS_FILE}`
 * when set, produced by the node's own `proxyTarget` so the shell script can never drift from
 * what the node launches (review #111 finding 5); that file holds the token too, is mode 0600,
 * and lives in the caller's cleaned-up run directory.
 *
 * Run it through the shell script, not by hand: it needs the Hub and the cookie to exist.
 */
import { writeFileSync } from "node:fs";
import { HubClient } from "@bokybot/client";
import {
  collectDeviceInfo,
  joinHub,
  mintProxyToken,
  proxyTarget,
} from "@bokybot/node";

/** The proxy token only has to outlive the two CLI runs (H-18b: short-lived by design). */
const TOKEN_TTL_MS = 20 * 60_000;

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") {
    process.stderr.write(`real-cli-proxy-setup: ${name} is required\n`);
    process.exit(2);
  }
  return value;
}

/** Single-quote a shell word, so a generated value can never break out (H-18b review). */
function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * A `source`-able shell fragment with the two CLIs' proxy env and argv, straight from
 * `proxyTarget`. The shell script sources it instead of hand-copying `coding-cli.ts`, so a
 * change to the node's proxy config changes the manual run too (review #111 finding 5).
 */
export function proxyTargetsScript(
  hub: string,
  token: string,
  modelRef: string,
): string {
  const ws = hub.replace(/^http/, "ws").replace(/\/+$/, "");
  const codex = proxyTarget("codex", ws, token, modelRef);
  const claude = proxyTarget("claude", ws, token, modelRef);
  if (codex === null || claude === null) {
    throw new Error("proxyTarget refused a CLI this script needs");
  }
  const lines: string[] = [`MODEL_REF=${shQuote(modelRef)}`];
  const entries = (env: Record<string, string>) =>
    Object.entries(env).map(([name, value]) => `${name}=${value}`);
  lines.push(`CODEX_ENV=(${entries(codex.env).map(shQuote).join(" ")})`);
  lines.push(`CODEX_PROVIDER_ARGS=(${codex.args.map(shQuote).join(" ")})`);
  lines.push(`CLAUDE_ENV=(${entries(claude.env).map(shQuote).join(" ")})`);
  lines.push(`CLAUDE_PROVIDER_ARGS=(${claude.args.map(shQuote).join(" ")})`);
  return `${lines.join("\n")}\n`;
}

/** Bun's WebSocket takes upgrade headers, so the owner's session cookie rides the upgrade. */
function cookieSocket(cookie: string): (url: string) => WebSocket {
  type HeaderSocket = {
    new (url: string, options: { headers: Record<string, string> }): WebSocket;
  };
  return (url) => {
    const Ctor = WebSocket as unknown as HeaderSocket;
    return new Ctor(url, { headers: { cookie } });
  };
}

async function main(): Promise<void> {
  const hub = required("BOKY_HUB_URL");
  const cookie = required("BOKY_SESSION_COOKIE");
  const apiKey = required("OPENCODE_GO_API_KEY");
  const baseUrl = required("OPENCODE_GO_BASE_URL");
  const providerName = process.env.BOKY_PROVIDER_NAME ?? "opencode-go";
  const deviceName = process.env.BOKY_DEVICE_NAME ?? "real-cli-e2e";
  const origin = hub.replace(/^ws/, "http").replace(/\/+$/, "");

  const client = new HubClient({
    url: hub.replace(/^http/, "ws"),
    session: true,
    cache: false,
    webSocket: cookieSocket(`boky_session=${cookie}`),
  });
  try {
    await client.connect();

    const { provider } = await client.providerAdd({
      name: providerName,
      kind: "openai-compatible",
      baseUrl,
      apiKey,
      allowPrivateHost: false,
    });
    process.stderr.write(`added provider ${provider.id}\n`);

    // The real node join flow: register a fresh key, read the code off "the device" (the
    // text joinHub prints), approve it in the signed-in owner's session, collect the
    // certificate. Then mint with the same key, exactly as coding_cli's proxy auth does.
    let resolveCodes!: (codes: { userCode: string; checkCode: string }) => void;
    const codes = new Promise<{ userCode: string; checkCode: string }>((r) => {
      resolveCodes = r;
    });
    const joining = joinHub({
      hub: origin,
      name: deviceName,
      deviceInfo: () => collectDeviceInfo(),
      out: (text) => {
        process.stderr.write(text);
        const userCode = /enter the code ([A-Z0-9-]{4,16})/i.exec(text);
        const checkCode =
          /check code[^\n]*\n\s*\n\s*([A-Z0-9]{4}-[A-Z0-9]{4})/i.exec(text);
        if (userCode?.[1] && checkCode?.[1]) {
          resolveCodes({ userCode: userCode[1], checkCode: checkCode[1] });
        }
      },
    });
    const { userCode, checkCode } = await codes;
    await client.deviceApprove({ userCode, checkCode });
    const identity = await joining;
    process.stderr.write(`device ${identity.certificate.deviceId} joined\n`);

    const token = await mintProxyToken(
      {
        deviceId: identity.certificate.deviceId,
        hubKeyId: identity.hubKeyId,
        privateKey: identity.privateKey,
      },
      { ttlMs: TOKEN_TTL_MS },
    );
    const targetsFile = process.env.BOKY_E2E_TARGETS_FILE;
    if (targetsFile) {
      const model = process.env.BOKY_E2E_MODEL ?? "deepseek-v4.1-flash";
      // 0600: the file carries the spend token, and it sits in the run dir the caller deletes.
      writeFileSync(
        targetsFile,
        proxyTargetsScript(hub, token, `${provider.id}/${model}`),
        {
          mode: 0o600,
        },
      );
    }
    process.stdout.write(`${provider.id}\n${token}\n`);
  } finally {
    client.close();
  }
}

if (import.meta.main) await main();
