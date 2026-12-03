/**
 * I-02, the M2 exit test (TASKS.md M2). It checks two things:
 *
 * 1. The scripted fresh-VM run: `fresh-vm/run.sh` launches a virgin VM with the cloud-init
 *    in `fresh-vm/user-data.yaml`, transfers the source and installs the Hub, with no config
 *    files touched by hand. A real VM cannot be booted from `bun test`, so this does not prove
 *    the run completes. It checks what it can without one: a source the VM can't fetch, a
 *    cloud-init that waits on a mount, a node the install would block on, settings files
 *    leaking into the VM, and the options `deploy/install.sh` must accept.
 * 2. A smoke check of the stopwatch journey: from a fresh data directory, claim the Hub with
 *    a passkey, add a provider, pair two devices, and chat with Boss across both. It is not
 *    the five-minute stopwatch, which also waits on Docker, a human and a real provider:
 *    that is the manual 🐳 run.
 *
 * Everything a real deployment uses is real: the assembled Hub (`assembleHub`, what
 * `main.ts` runs), its passkey verification, the pairing flow, two real nodes and the real
 * client. The model is the Hub's own OpenAI-compatible adapter talking to a local mock
 * endpoint (deterministic script, but a real HTTP round trip), so the "sign in to a
 * provider" step is exercised end to end. The browser walkthrough of the same journey is
 * `i02-ui.ts`; the manual fresh-VM run is the note in TASKS.md (it needs Docker and a VM,
 * neither of which is here).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HubClient } from "@bokybot/client";
import {
  assembleHub,
  BOOTSTRAP_USER_ID,
  createLogger,
  ensureDefaultBot,
  startHub,
} from "@bokybot/hub";
import { enableAllFeatures, testConfig } from "@bokybot/hub/testing";
import {
  type DeviceIdentity,
  joinHub,
  Node,
  silentLogger as nodeSilent,
  registerFilesTools,
} from "@bokybot/node";
import type { ConversationId, TraceStep } from "@bokybot/protocol";
import { fixtures } from "@bokybot/protocol/testing";
import { SoftAuthenticator } from "../security/harness/webauthn.ts";

// Per-test cleanup: `beforeEach` resets the array so a helper's cleanup can never leak into the
// next test even if this file is ever split or made concurrent. Bun already runs a file serially.
let cleanups: (() => Promise<void> | void)[] = [];
beforeEach(() => {
  cleanups = [];
});
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const PASSWORD = "correct horse battery staple";
const ROOT = join(import.meta.dir, "..", "..");

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function eventually<T>(read: () => T | undefined, ms = 5000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > until) throw new Error("timed out waiting");
    await Bun.sleep(20);
  }
}

type PasskeyOptions = { ceremony: string; options: { challenge: string } };

/** A Bun WebSocket accepts a `headers` option, which the browser's DOM type doesn't declare. */
type WsInit = { headers: Record<string, string> };

/** One turn the mock provider answers: a tool call, or a final text. */
type MockTurn =
  | { toolCalls: { name: string; args: Record<string, unknown> }[] }
  | { text: string };

function sseFrame(
  delta: Record<string, unknown>,
  finish: string | null,
): string {
  return `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
}

function mockReply(turn: MockTurn): string {
  if ("text" in turn) {
    return sseFrame({ content: turn.text }, null) + sseFrame({}, "stop");
  }
  const calls = turn.toolCalls.map((call, index) =>
    sseFrame(
      {
        tool_calls: [
          {
            index,
            id: `call_${index}`,
            type: "function",
            function: {
              name: call.name,
              arguments: JSON.stringify(call.args),
            },
          },
        ],
      },
      null,
    ),
  );
  return calls.join("") + sseFrame({}, "tool_calls");
}

/**
 * A local OpenAI-compatible endpoint: `GET /v1/models` and `POST /v1/chat/completions` as SSE.
 * The Hub's real provider adapter talks to it, so the "sign in to a provider" step reaches a
 * real HTTP provider rather than the scripted model. A request whose prompt is the provider
 * test's probe ("Reply with the single word OK.") always answers "OK"; every other request
 * consumes the next scripted turn. Requests are recorded so the test can prove they happened.
 */
function startMockProvider(script: MockTurn[]) {
  let next = 0;
  // The provider test's probe and the chats' model turns are counted apart: asserting on the
  // probe separately keeps `provider.test` from masking a chat that never reached the provider.
  const probeRequests: Record<string, unknown>[] = [];
  const turnRequests: Record<string, unknown>[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const { pathname } = new URL(request.url);
      if (pathname.endsWith("/models")) {
        return Response.json({ data: [{ id: "mock-model" }] });
      }
      if (pathname.endsWith("/chat/completions")) {
        const body = (await request.json()) as {
          messages?: { content?: unknown }[];
        };
        const content = body.messages?.at(-1)?.content;
        const probe =
          typeof content === "string" && content.includes("single word OK");
        (probe ? probeRequests : turnRequests).push(
          body as Record<string, unknown>,
        );
        const turn: MockTurn = probe
          ? { text: "OK" }
          : (script[next++] ?? { text: "" });
        return new Response(`${mockReply(turn)}data: [DONE]\n\n`, {
          headers: { "content-type": "text/event-stream" },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  cleanups.push(() => server.stop(true));
  return {
    baseUrl: `http://127.0.0.1:${server.port}/v1`,
    probeRequests,
    turnRequests,
  };
}

/**
 * A fresh Hub on a new data directory, claimed by a passkey, with a session cookie and a
 * session-authenticated client, ready to pair devices and chat — the state a user reaches
 * after the installer prints the QR.
 */
async function freshHub() {
  const dir = tempDir("i02-vm-");
  const logger = createLogger({ level: "error", sink: () => {} });
  const config = testConfig({ dataDir: dir });
  const assembled = await assembleHub(config, {
    logger,
    // No scripted model: each run resolves the provider the user adds below (H-16), so the
    // chat really goes out to a provider endpoint over HTTP. No model judge either (every ask
    // would go to a person), since the journey's writes are untainted and never ask.
    judge: null,
  });
  // DF-65: this suite exercises areas a fresh Hub has turned off.
  enableAllFeatures(assembled.storage);
  ensureDefaultBot(assembled.storage, BOOTSTRAP_USER_ID);
  const server = await startHub(config, {
    logger,
    handler: assembled.handler,
    authenticator: assembled.authenticator,
    routes: assembled.routes,
    pairing: assembled.pairing,
  });
  cleanups.push(async () => {
    await server.stop();
    await assembled.close();
  });
  // WebAuthn refuses IP-address origins, so the browser (and the cookie) is on localhost.
  const port = new URL(server.url).port;
  const origin = `http://localhost:${port}`;
  const post = (
    path: string,
    body: unknown,
    headers: Record<string, string> = {},
  ) =>
    fetch(`${server.url}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        host: `localhost:${port}`,
        origin,
        ...headers,
      },
      body: JSON.stringify(body),
    });
  const cookieOf = (r: Response) =>
    (r.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

  // Step 1 — claim, then add a passkey and sign in with only the passkey.
  const claimed = await post("/api/setup/admin", {
    username: "sarel",
    password: PASSWORD,
  });
  if (claimed.status !== 201) throw new Error("claim failed");
  const signedIn = cookieOf(claimed);
  const key = new SoftAuthenticator();
  const options = (await (
    await post("/api/auth/passkey/register/options", {}, { cookie: signedIn })
  ).json()) as PasskeyOptions;
  const registered = await post(
    "/api/auth/passkey/register/verify",
    {
      ceremony: options.ceremony,
      response: key.create(options.options.challenge, "localhost", origin),
    },
    { cookie: signedIn },
  );
  if (registered.status !== 201) throw new Error("passkey registration failed");
  const login = (await (
    await post("/api/auth/passkey/login/options", {})
  ).json()) as PasskeyOptions;
  const verified = await post("/api/auth/passkey/login/verify", {
    ceremony: login.ceremony,
    response: key.get(login.options.challenge, "localhost", origin),
  });
  const cookie = cookieOf(verified);
  if (!cookie) throw new Error("passkey sign-in failed");

  // The client signs in with the cookie on the socket upgrade, as the web app does.
  const socketUrl = `ws://localhost:${port}/ws/client`;
  const client = new HubClient({
    url: socketUrl,
    session: true,
    cache: false,
    webSocket: (url: string) =>
      new WebSocket(url, {
        headers: { cookie, Origin: origin },
      } satisfies WsInit as never),
  });
  cleanups.push(() => client.close());
  await client.connect();

  return { dir, origin, post, client, assembled, port };
}

/** Pairs one real node the way the QR/device-code flow does, and starts it. */
async function pairDevice(
  m: Awaited<ReturnType<typeof freshHub>>,
  name: string,
  info: typeof fixtures.vmInfo,
): Promise<{ node: Node; home: string }> {
  const home = tempDir(`i02-${name}-home-`);
  let printed = "";
  const joining = joinHub({
    hub: `http://localhost:${m.port}`,
    name,
    deviceInfo: () => ({ ...info, hostname: name, homeDir: home }),
    out: (t) => {
      printed += t;
    },
    sleep: () => Bun.sleep(20),
  });
  const userCode = await eventually(
    () => /code ([A-Z]{4}-[A-Z]{4})\./.exec(printed)?.[1],
  );
  const checkCode = await eventually(
    () =>
      /check code[^\n]*\n\n {2}([0-9A-Z]{4}-[0-9A-Z]{4})/.exec(printed)?.[1],
  );
  await m.client.deviceApprove({ userCode, checkCode });
  const joined = await joining;
  const device: DeviceIdentity = {
    ...joined,
    deviceId: joined.certificate.deviceId,
    userId: joined.certificate.userId,
  };
  const node = new Node({
    hubUrl: `ws://localhost:${m.port}/ws/node`,
    device,
    logger: nodeSilent,
    deviceInfo: () => ({ ...info, hostname: name, homeDir: home }),
  });
  registerFilesTools(node, { home });
  node.start();
  cleanups.push(() => node.stop());
  await node.whenReady(5000);
  return { node, home };
}

test("M2 journey smoke check: claim with a passkey → provider → 2 paired devices → chat across both", async () => {
  // The provider the user "signs in to": a real OpenAI-compatible HTTP endpoint that answers
  // the four turns of the two chats below (list on the VM, write on the PC).
  const provider = startMockProvider([
    { toolCalls: [{ name: "files_list", args: { path: "~", device: "vm" } }] },
    { text: "Your home on the VM has notes.md." },
    {
      toolCalls: [
        {
          name: "files_write",
          args: { path: "~/hello.txt", content: "hello\n", device: "pc" },
        },
      ],
    },
    { text: "Created hello.txt on your PC." },
  ]);
  const m = await freshHub();

  // Step 2 — sign in to a provider: an address-own-network keyless endpoint, as the UI's
  // "Ollama on…" does, then test it (which lists its models and sends one probe message).
  // `allowPrivateHost` is the owner's own-network toggle the UI sends (H-16); the caller is
  // the owner and the mock is on loopback, so it is not a test-only escape hatch.
  const added = await m.client.providerAdd({
    name: "Ollama",
    kind: "openai-compatible",
    baseUrl: provider.baseUrl,
    allowPrivateHost: true,
  });
  const providers = await m.client.providerList();
  expect(providers.providers.map((p) => p.name)).toContain("Ollama");
  const tested = await m.client.providerTest(added.provider.id, "mock-model");
  expect(tested.ok).toBe(true);
  expect(tested.models).toContain("mock-model");
  expect(tested.chat?.ok).toBe(true);
  expect(provider.probeRequests.length).toBe(1);

  // Point Boss at that provider, the last thing the onboarding flow does.
  const [bot] = m.assembled.storage.bots.list(BOOTSTRAP_USER_ID);
  if (!bot) throw new Error("no default bot");
  await m.client.botSetModel(bot.id, {
    providerId: added.provider.id,
    model: "mock-model",
  });
  // The journey works in the owner's real homes, so the owner gives Boss `host` (SB-02);
  // a `sandboxed` bot would see only its scratch folder (SB-03).
  m.assembled.storage.bots.update(BOOTSTRAP_USER_ID, bot.id, {
    sandbox: { mode: "host" },
  });

  // Step 3 — pair two devices (vm and pc) through the device-code flow.
  const vm = await pairDevice(m, "vm", fixtures.vmInfo);
  const pc = await pairDevice(m, "pc", fixtures.pcInfo);
  await eventually(() =>
    Object.values(m.client.store.getState().devices).filter(
      (d) => d.status === "online",
    ).length === 2
      ? true
      : undefined,
  );
  writeFileSync(join(vm.home, "notes.md"), "hi");

  // Step 4 — chat with Boss across both devices, through the real provider adapter. OB-61:
  // the first turn starts the main chat; the write goes in a topical chat, so it starts with
  // fresh context and the first turn's `files_list` output does not taint it into an approval.
  const ask = async (text: string, conversationId?: ConversationId) => {
    const sent = await m.client.chatSend({
      ...(conversationId ? { conversationId } : { botId: bot.id }),
      text,
    });
    const run = await eventually(() => {
      const r = m.client.store.getState().runs[sent.runId];
      return r && r.status !== "running" ? r : undefined;
    });
    const messages =
      m.client.store.getState().messages[sent.conversationId]?.all ?? [];
    const steps: readonly TraceStep[] =
      m.client.store.getState().steps[sent.runId] ?? [];
    return { run, messages, steps };
  };

  const first = await ask("list files in ~ on the VM");
  expect(first.run.status).toBe("succeeded");
  expect(
    m.client.store.getState().conversations[first.run.conversationId]?.kind,
  ).toBe("main");
  expect(first.messages.map((x) => x.role)).toEqual(["user", "assistant"]);
  expect(first.messages.at(-1)?.text).toBe("Your home on the VM has notes.md.");

  const topic = await m.client.conversationCreateTopic({
    botId: bot.id,
    title: "Write hello",
  });
  const second = await ask("create hello.txt on my PC", topic.conversation.id);
  expect(second.run.status).toBe("succeeded");
  expect(second.run.conversationId).not.toBe(first.run.conversationId);
  expect(
    m.client.store.getState().conversations[topic.conversation.id]?.kind,
  ).toBe("topic");
  expect(second.messages.at(-1)?.text).toBe("Created hello.txt on your PC.");
  expect(readFileSync(join(pc.home, "hello.txt"), "utf8")).toBe("hello\n");
  expect(() => readFileSync(join(vm.home, "hello.txt"))).toThrow();

  // The trace proves each answer ran on a different device.
  const deviceOf = (steps: readonly TraceStep[]) => {
    const call = steps.find((s) => s.kind === "tool_call");
    return call && "deviceId" in call ? call.deviceId : undefined;
  };
  const devices = m.client.store.getState().devices;
  const vmId = Object.values(devices).find((d) => d.name === "vm")?.id;
  const pcId = Object.values(devices).find((d) => d.name === "pc")?.id;
  expect(deviceOf(first.steps)).toBe(vmId);
  expect(deviceOf(second.steps)).toBe(pcId);

  // The provider endpoint really answered the two chats: one probe (asserted above) plus two
  // model turns per chat — a tool call and a final text.
  expect(provider.turnRequests.length).toBe(4);
});

describe("the scripted fresh-VM run", () => {
  const FRESH_VM = join(ROOT, "tests", "e2e", "fresh-vm");
  const runSh = () => readFileSync(join(FRESH_VM, "run.sh"), "utf8");
  // The script's commands, comments dropped and `\` continuations joined.
  const commands = () =>
    runSh()
      .replace(/\\\n\s*/g, "")
      .split("\n")
      .filter((l) => l.trim() !== "" && !l.trimStart().startsWith("#"));

  test("the cloud-init only prepares the VM, so it can't wait on a mount multipass attaches after it", () => {
    const raw = readFileSync(join(FRESH_VM, "user-data.yaml"), "utf8");
    expect(raw.startsWith("#cloud-config")).toBe(true);
    // Parse, don't pattern-match: Bun's built-in YAML parser proves the file is valid
    // cloud-init, not a string that happens to contain the right words. No new dependency.
    const yaml = Bun.YAML.parse(raw) as Record<string, unknown>;
    expect(yaml.packages).toEqual(["curl"]);
    // No runcmd/bootcmd at all: the install is run.sh's job, after cloud-init has finished.
    expect(Object.keys(yaml).sort()).toEqual([
      "package_update",
      "packages",
      "users",
    ]);
  });

  test("run.sh delivers the committed source by transfer, not a mount or a clone, and adds no node", () => {
    expect(Bun.spawnSync(["sh", "-n", join(FRESH_VM, "run.sh")]).exitCode).toBe(
      0,
    );
    const lines = commands();
    // The repository is private, so an anonymous clone on a fresh VM fails; a mount is only
    // attached after cloud-init, so nothing may depend on one.
    for (const line of lines) {
      expect(line).not.toMatch(/git clone|github\.com|--mount|multipass mount/);
    }
    const at = (re: RegExp) => {
      const i = lines.findIndex((l) => re.test(l));
      expect({ re: String(re), found: i > -1 }).toEqual({
        re: String(re),
        found: true,
      });
      return i;
    };
    const archive = at(/git -C "\$ROOT" archive .*HEAD$/);
    const launch = at(/^multipass launch --name i02 --cloud-init /);
    const ready = at(/^multipass exec i02 -- cloud-init status --wait/);
    const transfer = at(/^multipass transfer "\$SRC\/bokybot-src\.tar" i02:/);
    const extract = at(/^multipass exec i02 -- sudo tar -C \/opt\/bokybot /);
    const install = at(
      /^multipass exec i02 -- sudo sh \/opt\/bokybot\/deploy\/install\.sh/,
    );
    expect([archive, launch, ready, transfer, extract, install]).toEqual(
      [archive, launch, ready, transfer, extract, install].sort(
        (a, b) => a - b,
      ),
    );
    // Under sudo, SUDO_USER is set: without --no-node, install.sh would add a node and block
    // on an approval nobody can give before the claim.
    expect(lines[install]).toEndWith(
      "install.sh --network local --yes --no-node",
    );
    expect(lines.some((l) => l.includes("node.sh"))).toBe(false);

    const opts = (lines[install] ?? "")
      .split("install.sh ")[1]
      ?.split(" ")
      .filter((a) => a.startsWith("--"));
    expect(opts).toEqual(["--network", "--yes", "--no-node"]);
    const installer = readFileSync(join(ROOT, "deploy", "install.sh"), "utf8");
    for (const opt of opts ?? []) expect(installer).toContain(`${opt})`);
  });

  test("the extract keeps settings files and local scratch out of the VM at any depth, deploy/.env included", () => {
    const extract = commands().find((l) =>
      l.includes("sudo tar -C /opt/bokybot"),
    );
    const excludes = [...(extract ?? "").matchAll(/--exclude=([^\s"]+)/g)].map(
      (m) => m[1] ?? "",
    );
    expect(excludes).toEqual([
      ".env",
      ".env.*",
      ".claude",
      ".buntmp",
      ".buninstall",
      ".proof",
    ]);
    // A `./` prefix only matches at the archive root and missed deploy/.env (finding 2).
    for (const e of excludes) expect(e.startsWith("./")).toBe(false);

    // Run the real tar with the script's patterns over an archive laid out like `git archive`
    // (paths with no `./`), so the test fails if a pattern stops matching nested files.
    const src = tempDir("i02-src-");
    const dst = tempDir("i02-dst-");
    const kept = ["deploy/install.sh", "deploy/docker-compose.yml"];
    const dropped = [
      ".env",
      "deploy/.env",
      "deploy/.env.local",
      ".claude/settings.local.json",
      "packages/ui/.proof/shot.png",
      ".buntmp/x",
      ".buninstall/x",
    ];
    for (const f of [...kept, ...dropped]) {
      mkdirSync(join(src, f, ".."), { recursive: true });
      writeFileSync(join(src, f), "x");
    }
    const tarball = join(src, "..", `${src.split("/").at(-1)}.tar`);
    cleanups.push(() => rmSync(tarball, { force: true }));
    const top = [
      ".env",
      ".claude",
      ".buntmp",
      ".buninstall",
      "deploy",
      "packages",
    ];
    expect(
      Bun.spawnSync(["tar", "-C", src, "-cf", tarball, ...top]).exitCode,
    ).toBe(0);
    const x = Bun.spawnSync([
      "tar",
      "-C",
      dst,
      ...excludes.map((e) => `--exclude=${e}`),
      "-xf",
      tarball,
    ]);
    expect(x.exitCode).toBe(0);
    for (const f of kept)
      expect({ f, there: existsSync(join(dst, f)) }).toEqual({
        f,
        there: true,
      });
    for (const f of dropped)
      expect({ f, there: existsSync(join(dst, f)) }).toEqual({
        f,
        there: false,
      });
  });
});
