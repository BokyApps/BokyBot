import { afterEach, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ErrorCode,
  type HarnessView,
  RpcError,
  type RuntimeLogin,
  type UserId,
} from "@bokybot/protocol";
import { createLogger } from "../log.ts";
import { codexHome } from "./codex.ts";
import { type RuntimeLoginOptions, runtimeLogin } from "./login.ts";
import { harnessScanner } from "./scan.ts";

const OWNER = "user_owner" as UserId;
const URL = "https://claude.ai/oauth/authorize?code=true&state=xyz";
const CODE = "pasted-code-1234#state";
const LEAK = "sk-ant-oat01-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

/**
 * A fake `claude` on a temp PATH, POSIX sh builtins only. `login` prints what the real CLI
 * prints around its link (with terminal escapes, a stray credential and an off-host link),
 * then waits for the pasted code; the sign-in it records is what `auth status` reports.
 */
const CLAUDE = `#!/bin/sh
state="$CLAUDE_CONFIG_DIR/state"
case "$1 $2" in
"--version ") echo "2.1.300 (Claude Code)";;
"auth status") if [ -f "$state" ]; then read -r s < "$state"; echo "$s"; else echo '{"loggedIn":false}'; fi;;
"auth logout") echo '{"loggedIn":false}' > "$state"; echo "logged out $LOGOUT_MARK";;
"auth login")
  [ "$3" = "--claudeai" ] || exit 2
  echo $$ > "$CLAUDE_CONFIG_DIR/pid"
  printf '\\033[1mOpening browser to sign in\\342\\200\\246\\033[0m\\r\\n'
  printf 'Help: https://evil.example/phish \\r\\n'
  printf "Browser didn't open? Use the url below to sign in:\\r\\n\\r\\n${URL}\\r\\n\\r\\n"
  printf 'debug token ${LEAK}\\r\\n'
  printf 'Paste code here if prompted > '
  [ -n "$HANG" ] && while :; do read -r _ || exit 1; done
  read -r code
  if [ "$code" = "${CODE}" ]; then
    echo "{\\"loggedIn\\":true,\\"email\\":\\"$ACCOUNT\\"}" > "$state"
    echo "Login successful."
    exit 0
  fi
  echo "Invalid code"; exit 1;;
esac
`;

/** A fake `codex` whose device-code login prints a link and a one-time code, then waits. */
const CODEX = `#!/bin/sh
case "$1 $2" in
"--version ") echo "codex-cli 0.164.0";;
"login --device-auth")
  printf 'Follow these steps to sign in with ChatGPT using device code authorization:\\r\\n'
  printf '1. Open this link in your browser and sign in to your account\\r\\n   https://auth.openai.com/codex/device\\r\\n'
  printf '2. Enter this one-time code \\033[90m(expires in 15 minutes)\\033[0m\\r\\n   \\033[94mABCD-12345\\033[0m\\r\\n'
  read -r _ ; exit 0;;
esac
`;

/** OB-11: a fake `grok` whose device-code login prints what Grok CLI 1.0.70 prints. */
const GROK = `#!/bin/sh
case "$1 $2" in
"--version ") echo "grok 1.0.70 (f50904eaee6c) [stable]";;
"login --device-auth")
  printf 'To sign in, open this URL in your browser:\\r\\n  https://accounts.x.ai/oauth2/device?user_code=BF9Z-CAS6\\r\\n'
  printf '  (Could not open browser automatically \\342\\200\\224 open the URL above manually.)\\r\\n'
  printf 'Confirm this code in your browser:\\r\\n  BF9Z-CAS6\\r\\n'
  printf "Only continue with a code you requested. Don't share it with anyone.\\r\\nWaiting for authorization...\\r\\n"
  read -r _ ; exit 0;;
esac
`;

async function setup(overrides: Partial<RuntimeLoginOptions> = {}) {
  const root = await mkdtemp(join(tmpdir(), "df48-"));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  await mkdir(bin);
  for (const [name, body] of [
    ["claude", CLAUDE],
    ["codex", CODEX],
    ["grok", GROK],
  ] as const) {
    await writeFile(join(bin, name), body);
    await chmod(join(bin, name), 0o755);
  }
  const lines: string[] = [];
  const logger = createLogger({ level: "debug", sink: (l) => lines.push(l) });
  const events: RuntimeLogin[] = [];
  const hubEnv = {
    PATH: bin,
    HOME: join(root, "home"),
    BOKY_TOKEN: "hub-secret",
  };
  const scanner = harnessScanner({
    dataDir: join(root, "data"),
    env: hubEnv,
    managed: async () => null,
    claudeAuth: () => ({ mode: "subscription" }),
    denyAccounts: ["work@corp.example"],
    systemDirs: [],
    timeoutMs: 2000,
  });
  const login = runtimeLogin({
    dataDir: join(root, "data"),
    env: hubEnv,
    scan: scanner.scan,
    invalidate: scanner.invalidate,
    publish: (userId, view) => {
      expect(userId).toBe(OWNER);
      events.push(view);
    },
    logger,
    ...overrides,
  });
  cleanup.push(() => login.close());
  const until = async (state: RuntimeLogin["state"] | "url" | "code") => {
    for (let i = 0; i < 400; i++) {
      const last = events.at(-1);
      if (
        last?.state === state ||
        (state === "url" && last?.url && last.paste) ||
        (state === "code" && last?.deviceCode)
      )
        return last;
      await Bun.sleep(10);
    }
    throw new Error(`no ${state} event: ${JSON.stringify(events)}`);
  };
  return { root, bin, login, events, lines, until, scan: scanner.scan };
}

/** The fake reads its knobs from a file beside it: the child env only carries the allow-list. */
async function knobs(bin: string, vars: Record<string, string>) {
  const path = join(bin, "claude");
  const body = Object.entries(vars)
    .map(([k, v]) => `${k}='${v}'`)
    .join("\n");
  const script = await readFile(path, "utf8");
  await writeFile(path, script.replace("#!/bin/sh\n", `#!/bin/sh\n${body}\n`));
}

/** The fake login's process is gone (not merely silent) within a second. */
async function killed(root: string) {
  const pid = Number(
    await readFile(
      join(root, "data", "runtimes", "claude-code", "home", "pid"),
      "utf8",
    ),
  );
  for (let i = 0; i < 100; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await Bun.sleep(10);
  }
  return false;
}

const claudeRow = async (scan: () => Promise<HarnessView[]>) =>
  (await scan()).find((h) => h.id === "claude-code");

test("the Claude Code login relays only the sign-in URL and the paste prompt; the pasted code signs in and the re-scan reports the account", async () => {
  const { bin, login, events, until, lines, scan } = await setup();
  await knobs(bin, { ACCOUNT: "owner@example.com" });
  await login.start(OWNER, "claude-code");
  const waiting = await until("url");
  expect(waiting).toEqual({
    attemptId: expect.any(String),
    runtimeId: "claude-code",
    state: "waiting",
    url: URL,
    paste: true,
  });
  login.submit("claude-code", CODE, "default", OWNER);
  expect(await until("signed-in")).toEqual({
    attemptId: expect.any(String),
    runtimeId: "claude-code",
    state: "signed-in",
    account: "owner@example.com",
  });
  expect(events[0]).toEqual({
    attemptId: expect.any(String),
    runtimeId: "claude-code",
    state: "starting",
  });
  // Nothing but the relayed fields ever reached the browser.
  const sent = JSON.stringify(events);
  for (const absent of [LEAK, "evil.example", CODE, "Opening", "Login"])
    expect(sent).not.toContain(absent);
  // DF-58: arbitrary CLI output can hold credentials, so only the outcome is logged.
  const log = lines.join("\n");
  expect(log).toContain("runtime login ended");
  expect(log).not.toContain("Login successful.");
  expect(log).not.toContain("evil.example");
  expect(log).not.toContain(LEAK);
  expect(log).not.toContain(CODE);
  expect(await claudeRow(scan)).toMatchObject({
    signIn: "signed-in",
    account: "owner@example.com",
  });
});

test("the login runs under the Hub's own CLAUDE_CONFIG_DIR with the child-env allow-list, never the Hub's secrets", async () => {
  const { root, bin, login, until } = await setup();
  const script = await readFile(join(bin, "claude"), "utf8");
  await writeFile(
    join(bin, "claude"),
    script.replace(
      '"auth login")',
      `"auth login")\n  export -p > "${root}/login-env"`,
    ),
  );
  await login.start(OWNER, "claude-code");
  await until("url");
  const env = await readFile(join(root, "login-env"), "utf8");
  expect(env).toContain(
    `CLAUDE_CONFIG_DIR='${join(root, "data", "runtimes", "claude-code", "home")}'`,
  );
  expect(env).not.toContain("hub-secret");
  expect(env).not.toContain(join(root, "home"));
  login.cancel("claude-code", "default", OWNER);
});

test("a wrong pasted code fails the login and nothing is signed in", async () => {
  const { bin, login, until, scan } = await setup();
  await knobs(bin, { ACCOUNT: "owner@example.com" });
  await login.start(OWNER, "claude-code");
  await until("url");
  login.submit("claude-code", "wrong-code-0000", "default", OWNER);
  expect(await until("failed")).toEqual({
    attemptId: expect.any(String),
    runtimeId: "claude-code",
    state: "failed",
  });
  expect(await claudeRow(scan)).toMatchObject({ signIn: "signed-out" });
});

test("an account on the acct2 deny list is signed out again and reported refused", async () => {
  const { root, bin, login, until, scan } = await setup();
  await knobs(bin, { ACCOUNT: "Work@corp.example" });
  await login.start(OWNER, "claude-code");
  await until("url");
  login.submit("claude-code", CODE, "default", OWNER);
  expect(await until("refused")).toEqual({
    attemptId: expect.any(String),
    runtimeId: "claude-code",
    state: "refused",
    account: "Work@corp.example",
  });
  // `auth logout` ran: the Hub's config dir no longer holds the refused account.
  expect(
    await readFile(
      join(root, "data", "runtimes", "claude-code", "home", "state"),
      "utf8",
    ),
  ).toContain('"loggedIn":false');
  expect(await claudeRow(scan)).toMatchObject({ signIn: "signed-out" });
});

test("a login nobody finishes is killed at the timeout and reported timed-out", async () => {
  const { root, bin, login, until } = await setup({ timeoutMs: 300 });
  await knobs(bin, { HANG: "1" });
  await login.start(OWNER, "claude-code");
  await until("url");
  expect(await until("timed-out")).toEqual({
    attemptId: expect.any(String),
    runtimeId: "claude-code",
    state: "timed-out",
  });
  expect(await killed(root)).toBe(true);
  // The slot is free again, and the killed child can't be written to.
  expect(() => login.submit("claude-code", CODE, "default", OWNER)).toThrow(
    RpcError,
  );
  await login.start(OWNER, "claude-code");
  login.cancel("claude-code", "default", OWNER);
});

test("cancel kills the recorded child, frees the slot, and a second start while one runs is refused", async () => {
  const { root, bin, login, events, until } = await setup();
  await knobs(bin, { HANG: "1" });
  await login.start(OWNER, "claude-code");
  await until("url");
  try {
    await login.start(OWNER, "claude-code");
    throw new Error("must refuse");
  } catch (e) {
    expect((e as RpcError).code).toBe(ErrorCode.Conflict);
  }
  login.cancel("claude-code", "default", OWNER);
  expect(events.at(-1)).toEqual({
    attemptId: expect.any(String),
    runtimeId: "claude-code",
    state: "cancelled",
  });
  expect(await killed(root)).toBe(true);
  // Killed, not left running: no later event, and nothing to submit to.
  expect(events.at(-1)?.state).toBe("cancelled");
  expect(() => login.submit("claude-code", CODE, "default", OWNER)).toThrow(
    RpcError,
  );
});

test("a flow configured as parked is refused before anything is spawned", async () => {
  const { login, events } = await setup({ parked: ["codex"] });
  try {
    await login.start(OWNER, "codex");
    throw new Error("must refuse");
  } catch (e) {
    expect((e as RpcError).code).toBe(ErrorCode.Conflict);
  }
  expect(events).toEqual([]);
});

test("Codex's sign-in is open since DF-36 and runs in the Hub's own CODEX_HOME, with no OpenAI key or Hub secret", async () => {
  const { root, bin, login, until } = await setup();
  await writeFile(
    join(bin, "codex"),
    CODEX.replace(
      '"login --device-auth")',
      `"login --device-auth")
  echo "$CODEX_HOME|$HOME|\${OPENAI_API_KEY:-none}|\${BOKY_TOKEN:-none}" > "$CODEX_HOME/seen"`,
    ),
  );
  await login.start(OWNER, "codex");
  await until("code");
  const home = codexHome(join(root, "data"));
  expect((await readFile(join(home, "seen"), "utf8")).trim()).toBe(
    `${home}|${home}|none|none`,
  );
  login.cancel("codex", "default", OWNER);
});

test("only the code after Codex's one-time-code line is relayed, never another code-like word it prints", async () => {
  const { bin, login, until } = await setup();
  await writeFile(
    join(bin, "codex"),
    CODEX.replace(
      "printf 'Follow these steps",
      "printf 'Build RELEASE-2026X ready\\r\\n'\n  printf 'Follow these steps",
    ),
  );
  await login.start(OWNER, "codex");
  expect((await until("code"))?.deviceCode).toBe("ABCD-12345");
  login.cancel("codex", "default", OWNER);
});

test("a Codex sign-in nobody finishes is killed at the timeout and reported timed-out", async () => {
  const { login, until } = await setup({ timeoutMs: 300 });
  await login.start(OWNER, "codex");
  expect(await until("timed-out")).toEqual({
    attemptId: expect.any(String),
    runtimeId: "codex",
    state: "timed-out",
  });
});

test("the device-code flow relays the link and the one-time code, with nothing to paste", async () => {
  const { login, until } = await setup();
  await login.start(OWNER, "codex");
  expect(await until("code")).toEqual({
    attemptId: expect.any(String),
    runtimeId: "codex",
    state: "waiting",
    url: "https://auth.openai.com/codex/device",
    deviceCode: "ABCD-12345",
  });
  login.cancel("codex", "default", OWNER);
});

test("OB-11: Grok's device-code sign-in relays its x.ai link and the code it asks to confirm", async () => {
  const { login, until } = await setup();
  await login.start(OWNER, "grok");
  expect(await until("code")).toEqual({
    attemptId: expect.any(String),
    runtimeId: "grok",
    state: "waiting",
    url: "https://accounts.x.ai/oauth2/device?user_code=BF9Z-CAS6",
    deviceCode: "BF9Z-CAS6",
  });
  login.cancel("grok", "default", OWNER);
});

test("OB-12: OpenCode has no sign-in to start (its free models need no account), and nothing is spawned", async () => {
  const { login, events } = await setup();
  try {
    await login.start(OWNER, "opencode");
    throw new Error("must refuse");
  } catch (e) {
    expect((e as RpcError).code).toBe(ErrorCode.Conflict);
  }
  expect(events).toEqual([]);
});

test("Command Code guided sign-in passes BROWSER=false, relays studio URL + paste prompt, and signs out cleanly", async () => {
  const { root, bin, login, until, scan } = await setup();
  await mkdir(join(root, "data/runtimes/commandcode/home/.commandcode"), {
    recursive: true,
  });
  await writeFile(
    join(bin, "commandcode"),
    `#!/bin/sh
state="$HOME/.commandcode/auth.json"
case "$1" in
--version) echo "1.100.0";;
status)
  if [ -s "$state" ]; then echo "✔ Authenticated as studio-user"; else echo "Not logged in"; exit 1; fi;;
logout)
  : > "$state"; echo "Logged out";;
login)
  [ "$BROWSER" = "false" ] || exit 2
  printf 'Paste a valid API key below.\\r\\n> '
  read -r key
  if [ "$key" = "cc-secret-key-123" ]; then
    echo '{"apiKey":"cc-secret-key-123"}' > "$state"
    exit 0
  fi
  exit 1;;
esac
`,
  );
  await chmod(join(bin, "commandcode"), 0o755);
  await login.start(OWNER, "commandcode");
  const waiting = await until("waiting");
  expect(waiting).toEqual({
    attemptId: expect.any(String),
    runtimeId: "commandcode",
    state: "waiting",
    paste: true,
  });
  login.submit("commandcode", "cc-secret-key-123", "default", OWNER);
  expect(await until("signed-in")).toMatchObject({
    runtimeId: "commandcode",
    state: "signed-in",
  });
  expect((await scan()).find((h) => h.id === "commandcode")).toMatchObject({
    signIn: "signed-in",
  });
  expect(
    await readFile(
      join(root, "data/runtimes/commandcode/home/.commandcode/auth.json"),
      "utf8",
    ),
  ).toContain("cc-secret-key-123");
  await login.signOut("commandcode");
  expect((await scan()).find((h) => h.id === "commandcode")).toMatchObject({
    signIn: "signed-out",
  });
});

test("Command Code suppresses 127.0.0.1 callback URLs, surfaces invalid-key errors without raw CLI output, clears input on retry, and rejects blank/control keys", async () => {
  const { root, bin, login, events, until, scan } = await setup();
  await mkdir(join(root, "data/runtimes/commandcode/home/.commandcode"), {
    recursive: true,
  });
  await writeFile(
    join(bin, "commandcode"),
    `#!${process.execPath}
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const home = process.env.HOME;
const dir = join(home, ".commandcode");
const state = join(dir, "auth.json");
const cmd = process.argv[2];

if (cmd === "--version") {
  console.log("1.100.0");
  process.exit(0);
}
if (cmd === "status") {
  if (existsSync(state) && readFileSync(state, "utf8").trim()) {
    console.log("✔ Authenticated\\n  Provider: Command Code");
    process.exit(0);
  }
  console.error("✖ Not authenticated");
  console.log("\\nRun cmd login to authenticate.\\n");
  process.exit(1);
}
if (cmd === "logout") {
  rmSync(state, { force: true });
  process.exit(0);
}
if (cmd === "login") {
  if (process.env.BROWSER !== "false") process.exit(2);
  process.stdout.write(
    "Authorize in browser, or paste API key here\\n" +
      "If your browser doesn't open, go to this link:\\n" +
      "https://commandcode.ai/studio/auth/cli?callback=http%3A%2F%2F127.0.0.1%3A36355%2Fcallback&state=xyz&mode=redirect\\n",
  );
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  const chunks = [];
  let buf = "";
  process.stdin.on("data", (d) => {
    const s = d.toString("utf8");
    chunks.push(s);
    for (const ch of s) {
      if (ch === "\\x15") {
        buf = "";
        continue;
      }
      if (ch === "\\r" || ch === "\\n") {
        const key = buf;
        buf = "";
        if (key === "bad_key_raw_token") {
          process.stdout.write("That key was invalid. Try again. Invalid raw_secret_marker\\n");
        } else if (key === "user_good_key_456") {
          // Verify separated submit + Ctrl+U retry clearing chunks
          const hasCtrlU = chunks.some((c) => c === "\\x15");
          const hadMergedSubmit = chunks.some(
            (c) => c.includes("user_good_key_456") && c.includes("\\r"),
          );
          if (!hasCtrlU || hadMergedSubmit) process.exit(3);
          mkdirSync(dir, { recursive: true });
          writeFileSync(state, JSON.stringify({ apiKey: key, userName: "API Key" }));
          process.exit(0);
        }
      } else {
        buf += ch;
      }
    }
  });
}
`,
  );
  await chmod(join(bin, "commandcode"), 0o755);

  await login.start(OWNER, "commandcode");
  const waiting = await until("waiting");
  expect(waiting).toEqual({
    attemptId: expect.any(String),
    runtimeId: "commandcode",
    state: "waiting",
    url: "https://commandcode.ai/studio/auth/cli?callback=http%3A%2F%2F127.0.0.1%3A36355%2Fcallback&state=xyz",
    paste: true,
  });

  // Invalid keys with whitespace-only or control chars are rejected upfront.
  expect(() => login.submit("commandcode", "   ", "default", OWNER)).toThrow(
    RpcError,
  );
  expect(() =>
    login.submit("commandcode", "bad\nkey", "default", OWNER),
  ).toThrow(RpcError);

  // Submitting an invalid key surfaces a fixed Hub-authored error (no raw CLI text).
  const beforeSubmit = events.length;
  login.submit("commandcode", "bad_key_raw_token", "default", OWNER);
  const withErr = await (async () => {
    for (let i = 0; i < 400; i++) {
      const hit = events.slice(beforeSubmit).find((e) => e.error);
      if (hit) return hit;
      await Bun.sleep(10);
    }
    throw new Error(`no error event: ${JSON.stringify(events)}`);
  })();
  expect(withErr.error).toBe(
    "That Command Code key was invalid. Authorize again and copy the key shown on the fallback page.",
  );
  expect(withErr.error).not.toContain("raw_secret_marker");

  // Retry clears stale error immediately, clears Ink input via Ctrl+U, and completes sign-in.
  login.submit("commandcode", "  user_good_key_456 ", "default", OWNER);
  expect(events.at(-1)?.error).toBeUndefined();
  expect(await until("signed-in")).toEqual({
    attemptId: expect.any(String),
    runtimeId: "commandcode",
    state: "signed-in",
  });
  expect((await scan()).find((h) => h.id === "commandcode")).toMatchObject({
    signIn: "signed-in",
  });
});

test("a CLI that is not installed is refused before anything is spawned", async () => {
  const { bin, login, events } = await setup();
  await rm(join(bin, "claude"));
  try {
    await login.start(OWNER, "claude-code");
    throw new Error("must refuse");
  } catch (e) {
    expect((e as RpcError).code).toBe(ErrorCode.Conflict);
  }
  expect(events).toEqual([]);
});

test("DF-50: Sign out runs the CLI's own sign-out under the Hub's config dir, and is refused while a sign-in runs or with no CLI", async () => {
  const { root, bin, login, until, scan } = await setup();
  // Signed in to a deny-listed account outside the guided sign-in.
  const home = join(root, "data", "runtimes", "claude-code", "home");
  await mkdir(home, { recursive: true });
  await writeFile(
    join(home, "state"),
    '{"loggedIn":true,"email":"work@corp.example"}',
  );
  expect(await claudeRow(scan)).toMatchObject({ signIn: "refused" });
  await login.signOut("claude-code");
  expect(await claudeRow(scan)).toMatchObject({ signIn: "signed-out" });

  await knobs(bin, { HANG: "1" });
  await login.start(OWNER, "claude-code");
  await until("url");
  await expect(login.signOut("claude-code")).rejects.toMatchObject({
    code: ErrorCode.Conflict,
  });
  login.cancel("claude-code", "default", OWNER);
  await rm(join(bin, "claude"));
  await expect(login.signOut("claude-code")).rejects.toMatchObject({
    code: ErrorCode.Conflict,
  });
});

test("OB-58: a finished sign-in drops the cached scan, so the picker's next read sees it", async () => {
  const { bin, login, until, scan } = await setup();
  await knobs(bin, { ACCOUNT: "owner@example.com" });
  // The picker's first read caches "signed out".
  expect(await claudeRow(scan)).toMatchObject({ signIn: "signed-out" });
  await login.start(OWNER, "claude-code");
  await until("url");
  login.submit("claude-code", CODE, "default", OWNER);
  await until("signed-in");
  expect(await claudeRow(scan)).toMatchObject({
    signIn: "signed-in",
    account: "owner@example.com",
  });
});

test("OB-58: a sign-out drops the cached scan too", async () => {
  const { bin, login, until, scan } = await setup();
  await knobs(bin, { ACCOUNT: "owner@example.com" });
  await login.start(OWNER, "claude-code");
  await until("url");
  login.submit("claude-code", CODE, "default", OWNER);
  await until("signed-in");
  expect(await claudeRow(scan)).toMatchObject({ signIn: "signed-in" });
  await login.signOut("claude-code");
  expect(await claudeRow(scan)).toMatchObject({ signIn: "signed-out" });
});

/** The fake login's pid, read before something else could start another one. */
const loginPid = async (root: string) =>
  Number(
    await readFile(
      join(root, "data", "runtimes", "claude-code", "home", "pid"),
      "utf8",
    ),
  );

async function gone(pid: number) {
  for (let i = 0; i < 100; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await Bun.sleep(10);
  }
  return false;
}

/** A fake `claude` whose login prints `body` (printf format, sh-quoted) and then waits. */
async function claudePrinting(bin: string, version: string, body: string) {
  await writeFile(
    join(bin, "claude"),
    `#!/bin/sh
case "$1 $2" in
"--version ") echo "${version} (Claude Code)";;
"auth status") echo '{"loggedIn":false}';;
"auth login")
  echo $$ > "$CLAUDE_CONFIG_DIR/pid"
  printf ${body}
  read -r _; exit 1;;
esac
`,
  );
  await chmod(join(bin, "claude"), 0o755);
}

// What Claude Code 2.1.348 prints (captured from its PTY; the state value is synthetic).
const URL_348 =
  "https://claude.ai/oauth/authorize?z-TESTnYczPMV9D_sIXIg55Oy-xsSFjeSNO8hf3A_c8Vj000";

test("Claude Code 2.1.348: its OSC 8 hyperlinked, colored link is relayed with the paste prompt, and no raw output leaves the Hub", async () => {
  const { bin, login, events, until, lines } = await setup();
  await claudePrinting(
    bin,
    "2.1.348",
    `'Opening browser to sign in\\342\\200\\246\\r\\nIf the browser didn'"'"'t open, visit:\\r\\n\\033]8;;${URL_348}\\007\\033[94m${URL_348}\\033[39m\\033]8;;\\007\\r\\ndebug token ${LEAK}\\r\\nPaste code here if prompted > '`,
  );
  await login.start(OWNER, "claude-code");
  expect(await until("url")).toEqual({
    attemptId: expect.any(String),
    runtimeId: "claude-code",
    state: "waiting",
    url: URL_348,
    paste: true,
  });
  login.cancel("claude-code", "default", OWNER);
  const sent = JSON.stringify(events);
  for (const absent of [LEAK, "Opening", "browser", "\u001b"])
    expect(sent).not.toContain(absent);
  const log = lines.join("\n");
  expect(log).toContain("runtime login ended");
  expect(log).toContain('"sawUrl":true');
  expect(log).not.toContain(URL_348);
  expect(log).not.toContain(LEAK);
});

test("an OSC 8 hyperlink whose visible text is not a URL still relays its allow-listed target, never an off-host one", async () => {
  const { bin, login, events, until } = await setup();
  const target = "https://claude.ai/oauth/authorize?code=true&state=osc8";
  await claudePrinting(
    bin,
    "2.1.348",
    `'\\033]8;;https://evil.example/phish\\007Help\\033]8;;\\007\\r\\n\\033]8;id=1;${target}\\033\\\\Click here to sign in\\033]8;;\\033\\\\\\r\\nPaste code here if prompted > '`,
  );
  await login.start(OWNER, "claude-code");
  expect(await until("url")).toEqual({
    attemptId: expect.any(String),
    runtimeId: "claude-code",
    state: "waiting",
    url: target,
    paste: true,
  });
  login.cancel("claude-code", "default", OWNER);
  expect(JSON.stringify(events)).not.toContain("evil.example");
});

test("active() is the owner's running sign-in only, and nothing once it ends", async () => {
  const { bin, login, until } = await setup();
  await knobs(bin, { HANG: "1" });
  expect(login.active(OWNER)).toBeUndefined();
  await login.start(OWNER, "claude-code");
  const waiting = await until("url");
  expect(login.active(OWNER)).toEqual(waiting);
  expect(login.active("user_other" as UserId)).toBeUndefined();
  login.cancel("claude-code", "default", OWNER);
  expect(login.active(OWNER)).toBeUndefined();
});

test("replace stops the owner's running sign-in (killing its CLI) and starts the new one; without it a second start is refused", async () => {
  const { root, bin, login, events, until } = await setup();
  await knobs(bin, { HANG: "1" });
  await login.start(OWNER, "claude-code");
  await until("url");
  const first = await loginPid(root);
  await expect(login.start(OWNER, "codex")).rejects.toMatchObject({
    code: ErrorCode.Conflict,
  });
  await expect(
    login.start(OWNER, "codex", "default", { replace: false }),
  ).rejects.toMatchObject({ code: ErrorCode.Conflict });

  // Same runtime and account: the old CLI is killed, a new one starts.
  await login.start(OWNER, "claude-code", "default", { replace: true });
  expect(await gone(first)).toBe(true);
  expect(events).toContainEqual({
    attemptId: expect.any(String),
    runtimeId: "claude-code",
    state: "cancelled",
  });
  for (let i = 0; i < 100 && (await loginPid(root)) === first; i++)
    await Bun.sleep(10);
  const second = await loginPid(root);
  expect(second).not.toBe(first);
  await until("url");
  expect(login.active(OWNER)?.runtimeId).toBe("claude-code");

  // Another runtime: the Claude Code login ends, Codex's begins.
  await login.start(OWNER, "codex", "default", { replace: true });
  expect(await gone(second)).toBe(true);
  expect(await until("code")).toMatchObject({
    runtimeId: "codex",
    deviceCode: "ABCD-12345",
  });
  expect(login.active(OWNER)?.runtimeId).toBe("codex");
  login.cancel("codex", "default", OWNER);
});

test("replace never cancels the running sign-in for an invalid target, and never another user's sign-in", async () => {
  const OTHER = "user_other" as UserId;
  const events: RuntimeLogin[] = [];
  const { bin, login } = await setup({
    parked: ["grok"],
    publish: (_userId, view) => events.push(view),
  });
  await knobs(bin, { HANG: "1" });
  await login.start(OTHER, "claude-code");
  for (let i = 0; i < 400 && !login.active(OTHER)?.url; i++)
    await Bun.sleep(10);
  expect(login.active(OTHER)?.url).toBe(URL);
  await expect(
    login.start(OWNER, "codex", "default", { replace: true }),
  ).rejects.toMatchObject({ code: ErrorCode.Conflict });
  expect(login.active(OTHER)?.state).toBe("waiting");

  // The owner of the running sign-in, asking for targets that can't start.
  for (const id of ["opencode", "grok"] as const)
    await expect(
      login.start(OTHER, id, "default", { replace: true }),
    ).rejects.toMatchObject({ code: ErrorCode.Conflict });
  await expect(
    login.start(OTHER, "antigravity", "a-second", { replace: true }),
  ).rejects.toMatchObject({ code: ErrorCode.NotFound });
  expect(login.active(OTHER)?.state).toBe("waiting");
  // Another user can neither answer nor stop it, even naming the right account.
  expect(() => login.submit("claude-code", CODE, "default", OWNER)).toThrow(
    RpcError,
  );
  login.cancel("claude-code", "default", OWNER);
  expect(login.active(OTHER)?.state).toBe("waiting");
  expect(events.some((e) => e.state === "cancelled")).toBe(false);
  login.cancel("claude-code", "default", OTHER);
  expect(login.active(OTHER)).toBeUndefined();
});

test("a start cancelled while scanning publishes its own cancellation and cannot reclaim the slot", async () => {
  const gate = Promise.withResolvers<HarnessView[]>();
  const entered = Promise.withResolvers<void>();
  let realScan: () => Promise<HarnessView[]>;
  let first = true;
  const { root, bin, login, events, until, scan } = await setup({
    scan: () => {
      if (!first) return realScan();
      first = false;
      entered.resolve();
      return gate.promise;
    },
  });
  realScan = scan;
  const pending = login.start(OWNER, "claude-code");
  await entered.promise;
  const preparing = login.active(OWNER);
  expect(preparing?.state).toBe("starting");
  expect(typeof preparing?.attemptId).toBe("string");
  expect(login.hasActive()).toBe(true);
  await expect(
    login.start(OWNER, "codex", "default", { replace: true }),
  ).rejects.toMatchObject({ code: ErrorCode.Conflict });
  login.cancel("claude-code", "default", OWNER);
  expect(login.hasActive()).toBe(false);
  const next = await login.start(OWNER, "codex");
  gate.resolve([
    {
      id: "claude-code",
      path: join(bin, "claude"),
      found: "system",
      tooOld: false,
      adapter: "ready",
      signIn: "signed-out",
    },
  ]);
  const attemptId = await pending;
  expect(preparing?.attemptId).toBe(attemptId);
  expect(events.filter((e) => e.runtimeId === "claude-code")).toEqual([
    { runtimeId: "claude-code", state: "cancelled", attemptId },
  ]);
  await until("code");
  expect(login.active(OWNER)?.attemptId).toBe(next);
  await expect(
    readFile(join(root, "data", "runtimes", "claude-code", "home", "pid")),
  ).rejects.toThrow();
  login.cancel("codex", "default", OWNER);
});

test("every view of an attempt carries its attemptId: start's answer, active() and its events, and a replacement is a new attempt", async () => {
  const { bin, login, events, until } = await setup();
  await knobs(bin, { HANG: "1" });
  const first = await login.start(OWNER, "claude-code");
  await until("url");
  expect(typeof first).toBe("string");
  expect(login.active(OWNER)?.attemptId).toBe(first);
  expect(events.length).toBeGreaterThan(1);
  for (const e of events) expect(e.attemptId).toBe(first);
  const seen = events.length;
  const second = await login.start(OWNER, "codex", "default", {
    replace: true,
  });
  expect(second).not.toBe(first);
  await until("code");
  const after = events.slice(seen);
  expect(after[0]).toEqual({
    runtimeId: "claude-code",
    state: "cancelled",
    attemptId: first,
  });
  for (const e of after.slice(1)) expect(e.attemptId).toBe(second);
  expect(login.active(OWNER)?.attemptId).toBe(second);
  login.cancel("codex", "default", OWNER);
  expect(events.at(-1)).toEqual({
    runtimeId: "codex",
    state: "cancelled",
    attemptId: second,
  });
});

test("a replacement whose target is missing, too old or can't be prepared leaves the running sign-in alone and no phantom slot", async () => {
  let rows: HarnessView[] = [];
  let failScan = false;
  const { root, bin, login, events, until, scan } = await setup({
    scan: async () => {
      if (failScan) throw new Error("scan failed");
      return rows;
    },
  });
  rows = await scan();
  await knobs(bin, { HANG: "1" });
  const attemptId = await login.start(OWNER, "claude-code");
  await until("url");
  const pid = await loginPid(root);
  const unharmed = () => {
    expect(login.active(OWNER)).toMatchObject({
      runtimeId: "claude-code",
      state: "waiting",
      attemptId,
    });
    expect(events.some((e) => e.state === "cancelled")).toBe(false);
    process.kill(pid, 0);
  };

  const replace = () =>
    login.start(OWNER, "codex", "default", { replace: true });
  failScan = true;
  await expect(replace()).rejects.toThrow("scan failed");
  unharmed();
  failScan = false;
  const codex = rows.find((row) => row.id === "codex");
  if (!codex?.path) throw new Error("missing fixture");
  codex.found = "none";
  await expect(replace()).rejects.toMatchObject({ code: ErrorCode.Conflict });
  unharmed();
  codex.found = "system";
  codex.tooOld = true;
  await expect(replace()).rejects.toMatchObject({ code: ErrorCode.Conflict });
  unharmed();

  // Reuse the scan result so the sign-in's own mkdir encounters the file.
  codex.tooOld = false;
  await rm(join(root, "data", "runtimes", "codex", "home"), {
    recursive: true,
    force: true,
  });
  await writeFile(join(root, "data", "runtimes", "codex", "home"), "");
  await expect(
    login.start(OWNER, "codex", "default", { replace: true }),
  ).rejects.toThrow();
  unharmed();

  // Nothing was left holding the slot: once the real sign-in ends, a new one starts.
  login.cancel("claude-code", "default", OWNER);
  expect(login.active(OWNER)).toBeUndefined();
  expect(login.hasActive()).toBe(false);
  await rm(join(root, "data", "runtimes", "codex", "home"));
  await login.start(OWNER, "codex");
  await until("code");
  login.cancel("codex", "default", OWNER);
});

test("a start whose preparation throws leaves no phantom sign-in behind", async () => {
  let path = "";
  const { root, bin, login, until } = await setup({
    scan: async () => [
      {
        id: "codex",
        path,
        found: "system",
        tooOld: false,
        adapter: "ready",
        signIn: "signed-out",
      },
    ],
  });
  path = join(bin, "codex");
  await mkdir(join(root, "data", "runtimes", "codex"), { recursive: true });
  await writeFile(join(root, "data", "runtimes", "codex", "home"), "");
  await expect(login.start(OWNER, "codex")).rejects.toThrow();
  expect(login.active(OWNER)).toBeUndefined();
  expect(login.hasActive()).toBe(false);
  await rm(join(root, "data", "runtimes", "codex", "home"));
  await login.start(OWNER, "codex");
  await until("code");
  login.cancel("codex", "default", OWNER);
});

test("a preparation failure closes the starting view already returned to another device", async () => {
  const scan = Promise.withResolvers<HarnessView[]>();
  const entered = Promise.withResolvers<void>();
  const { login, events } = await setup({
    scan: () => {
      entered.resolve();
      return scan.promise;
    },
  });
  const pending = login.start(OWNER, "claude-code");
  await entered.promise;
  const view = login.active(OWNER);
  expect(view?.state).toBe("starting");
  if (!view) throw new Error("expected active view");
  scan.reject(new Error("scan failed"));
  await expect(pending).rejects.toThrow("scan failed");
  expect(events).toEqual([{ ...view, state: "failed" }]);
  expect(login.active(OWNER)).toBeUndefined();
  expect(login.hasActive()).toBe(false);
});

test("malformed OSC 8 and visible URLs with embedded controls are never relayed", async () => {
  const { bin, login, events, until } = await setup();
  const output = [
    "https://claude.ai/bad\\001url",
    "https://claude.ai/bad\\177url",
    "https://claude.ai/bad\\033[31murl",
    "\\033]8;;https://claude.ai/bad\\001url\\007Sign in\\033]8;;\\007",
    "\\033]8;;https://claude.ai/bad url\\007Sign in\\033]8;;\\007",
    "\\033]8;;https://claude.ai/unterminated Sign in",
    "Paste code here if prompted > ",
  ].join("\\r\\n");
  await claudePrinting(bin, "2.1.348", `'${output}'`);
  await login.start(OWNER, "claude-code");
  expect(await until("waiting")).toEqual({
    attemptId: expect.any(String),
    runtimeId: "claude-code",
    state: "waiting",
    paste: true,
  });
  expect(events.some((e) => e.url)).toBe(false);
  login.cancel("claude-code", "default", OWNER);
});
