/**
 * Mobile app browser sign-in flow (U-21): `/app/login` and `/api/auth/app/*`.
 */
import { createHash, randomBytes } from "node:crypto";
import type { UserId } from "@bokybot/protocol";
import type { HubApp } from "../http.ts";
import type { Logger } from "../log.ts";
import { readSessionCookie } from "./cookie.ts";
import { readJsonBody } from "./index.ts";
import type { Accounts } from "./service.ts";
import { authenticateSession } from "./session-auth.ts";

export const APP_CALLBACK_URL = "bokybot://auth";
export const APP_CODE_TTL_MS = 5 * 60_000;
export const MAX_PENDING_CODES = 100;

const NO_STORE = { "cache-control": "no-store" };
const STATE = /^[A-Za-z0-9_-]{16,128}$/;
const CODE = /^[A-Za-z0-9_-]{16,512}$/;
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;

interface PendingCode {
  userId: UserId;
  state: string;
  challenge?: string;
  authAt: number;
  reauth?: boolean;
}

export function appPasskeyBinding(value: unknown) {
  if (!value || typeof value !== "object") return null;
  const { state, challenge } = value as Record<string, unknown>;
  return typeof state === "string" &&
    STATE.test(state) &&
    typeof challenge === "string" &&
    CHALLENGE.test(challenge)
    ? { state, challenge }
    : null;
}

export class AppCodes {
  readonly #pending = new Map<string, PendingCode & { expiresAt: number }>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  issue(pending: PendingCode): string {
    while (this.#pending.size >= MAX_PENDING_CODES) {
      const oldest = this.#pending.keys().next();
      if (oldest.done) break;
      this.#pending.delete(oldest.value);
    }
    const code = randomBytes(32).toString("base64url");
    this.#pending.set(code, {
      ...pending,
      expiresAt: this.#now() + APP_CODE_TTL_MS,
    });
    return code;
  }

  take(code: string): PendingCode | null {
    const found = this.#pending.get(code);
    if (found === undefined) return null;
    this.#pending.delete(code);
    return found.expiresAt <= this.#now() ? null : found;
  }

  get size(): number {
    return this.#pending.size;
  }
}

export interface AppLoginRoutesOptions {
  accounts: Accounts;
  logger: Logger;
  codes: AppCodes;
  callbackUrl?: string;
}

export function appLoginRoutes(options: AppLoginRoutesOptions) {
  const { accounts, codes, logger } = options;
  const callbackUrl = options.callbackUrl ?? APP_CALLBACK_URL;

  return (app: HubApp) => {
    app.get("/app/login", (c) => {
      const state = c.req.query("state") ?? "";
      const redirect = c.req.query("redirect") ?? "";
      if (!STATE.test(state))
        return c.text("this sign-in link is not valid", 400, NO_STORE);
      if (redirect !== callbackUrl)
        return c.text("this sign-in link is not for this app", 400, NO_STORE);
      const reauth = c.req.query("reauth") === "1";
      if (
        reauth &&
        !appPasskeyBinding({ state, challenge: c.req.query("challenge") })
      ) {
        return c.text("this passkey link is not valid", 400, NO_STORE);
      }
      return c.html(loginPage(callbackUrl, reauth), 200, NO_STORE);
    });

    app.get("/app/login.js", (c) =>
      c.text(LOGIN_JS, 200, {
        ...NO_STORE,
        "content-type": "application/javascript; charset=utf-8",
      }),
    );

    app.get("/app/login.css", (c) =>
      c.text(LOGIN_CSS, 200, {
        ...NO_STORE,
        "content-type": "text/css; charset=utf-8",
      }),
    );

    app.post("/api/auth/app/code", async (c) => {
      const { sessionCookie: token } = readSessionCookie(
        c.req.header("cookie"),
      );
      if (token && accounts.pendingPasswordChangeUser(token)) {
        return c.json(
          {
            error: "password_change_required",
            message:
              "You must change your temporary password before continuing.",
          },
          403,
          NO_STORE,
        );
      }
      const userId = token ? accounts.sessionUser(token) : null;
      if (!userId) return c.json({ error: "signed_out" }, 401, NO_STORE);
      const b = await readJsonBody(c);
      const state = typeof b?.state === "string" ? b.state : "";
      if (!STATE.test(state))
        return c.json({ error: "invalid" }, 400, NO_STORE);
      const challenge = b?.challenge;
      if (
        challenge !== undefined &&
        (typeof challenge !== "string" || !CHALLENGE.test(challenge))
      ) {
        return c.json({ error: "invalid" }, 400, NO_STORE);
      }
      const authAt = token
        ? accounts.sessionAuthTime(accounts.digestOf(token))
        : null;
      if (authAt === null)
        return c.json({ error: "signed_out" }, 401, NO_STORE);
      const code = codes.issue({
        userId,
        state,
        authAt,
        ...(challenge ? { challenge } : {}),
      });
      logger.info("the app asked for a sign-in code", { userId });
      return c.json({ code, state }, 200, NO_STORE);
    });

    app.post("/api/auth/app/exchange", async (c) => {
      const b = await readJsonBody(c);
      const code = typeof b?.code === "string" ? b.code : "";
      if (!CODE.test(code)) return c.json({ error: "invalid" }, 400, NO_STORE);
      const pending = codes.take(code);
      if (!pending) return c.json({ error: "invalid" }, 400, NO_STORE);
      const verifier = b?.verifier;
      if (!pending.challenge && verifier !== undefined) {
        return c.json({ error: "invalid" }, 400, NO_STORE);
      }
      if (pending.challenge) {
        if (
          typeof verifier !== "string" ||
          !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) ||
          createHash("sha256").update(verifier).digest("base64url") !==
            pending.challenge
        ) {
          return c.json({ error: "invalid" }, 400, NO_STORE);
        }
      }
      if (pending.reauth !== (b?.reauth === true ? true : undefined)) {
        return c.json({ error: "invalid" }, 400, NO_STORE);
      }
      if (accounts.roleOf(pending.userId) === null) {
        return c.json({ error: "signed_out" }, 401, NO_STORE);
      }
      if (accounts.mustChangePassword(pending.userId)) {
        return c.json(
          {
            error: "password_change_required",
            message:
              "You must change your temporary password before continuing.",
          },
          403,
          NO_STORE,
        );
      }
      if (pending.reauth) {
        const session = authenticateSession(
          c.req.header("authorization"),
          undefined,
          (token) => (token ? accounts.sessionUser(token) : null),
        );
        if (!session.ok || session.userId !== pending.userId) {
          return c.json({ error: "invalid" }, 401, NO_STORE);
        }
        accounts.markRecent(accounts.digestOf(session.token), pending.authAt);
        return c.json({ token: session.token }, 200, NO_STORE);
      }
      const token = accounts.startSession(
        pending.userId,
        c.req.header("user-agent") ?? null,
        pending.authAt,
      );
      logger.info("the app exchanged a sign-in code", {
        userId: pending.userId,
      });
      return c.json({ token }, 200, NO_STORE);
    });
  };
}

function loginPage(callbackUrl: string, reauth: boolean): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="boky-callback" content="${callbackUrl}" />
    <title>Sign in to BokyBot</title>
    <link rel="stylesheet" href="/app/login.css" />
  </head>
  <body>
    <main>
      <h1>BokyBot</h1>
      <p id="status">Checking…</p>
      <button id="passkey" type="button">Sign in with a passkey</button>
      <a id="return-to-app" hidden>Return to BokyBot</a>
      ${
        reauth
          ? ""
          : `<form id="password">
        <label for="login">Login name</label>
        <input id="login" name="login" autocomplete="username" />
        <label for="pass">Password</label>
        <input id="pass" name="pass" type="password" autocomplete="current-password" />
        <label for="totp">Code (if you have one)</label>
        <input id="totp" name="totp" inputmode="numeric" autocomplete="one-time-code" />
        <button type="submit">Sign in</button>
      </form>`
      }
    </main>
    <script src="/app/login.js" type="module"></script>
  </body>
</html>
`;
}

const LOGIN_CSS = `body {
  font-family: system-ui, sans-serif;
  margin: 0;
  padding: 2rem 1rem;
  background: #101418;
  color: #e8eaed;
}
main {
  max-width: 22rem;
  margin: 0 auto;
}
h1 {
  font-size: 1.4rem;
}
label {
  display: block;
  margin-top: 0.75rem;
  font-size: 0.85rem;
}
input {
  width: 100%;
  padding: 0.5rem;
  margin-top: 0.25rem;
  box-sizing: border-box;
}
button {
  margin-top: 1rem;
  padding: 0.6rem 1rem;
}
#status {
  min-height: 1.2em;
}
form {
  margin-top: 1.5rem;
  border-top: 1px solid #333;
  padding-top: 0.5rem;
}
`;

const LOGIN_JS = `const params = new URLSearchParams(location.search);
const state = params.get("state") ?? "";
const challenge = params.get("challenge") ?? undefined;
const reauth = params.get("reauth") === "1";
const meta = document.querySelector('meta[name="boky-callback"]');
const callback = meta?.content ?? "bokybot://auth";
const status = document.getElementById("status");
const passkeyButton = document.getElementById("passkey");
const form = document.getElementById("password");
const returnLink = document.getElementById("return-to-app");

function say(text) {
  if (status) status.textContent = text;
}

function base64ToBytes(value) {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(padded + "===".slice((padded.length + 3) % 4));
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

function bytesToBase64(bytes) {
  let raw = "";
  for (const byte of new Uint8Array(bytes)) raw += String.fromCharCode(byte);
  return btoa(raw).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
}

async function post(path, body) {
  const res = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "same-origin",
    body: JSON.stringify(body),
  });
  const payload = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, payload };
}

function returnToApp(code) {
  if (typeof code !== "string" || code === "") {
    say("the Hub sent no sign-in code");
    return;
  }
  const url = new URL(callback);
  url.searchParams.set("code", code);
  url.searchParams.set("state", state);
  returnLink.href = url.toString();
  returnLink.hidden = false;
  say("You can return to BokyBot.");
  location.replace(url.toString());
}

async function backToApp() {
  const r = await post("/api/auth/app/code", { state, challenge });
  if (!r.ok) {
    if (r.status === 403 && r.payload?.error === "password_change_required") {
      say("You must change your temporary password first. Redirecting…");
      const returnTo = encodeURIComponent(location.pathname + location.search);
      location.replace("/?returnTo=" + returnTo);
      return;
    }
    say("the Hub refused to make a sign-in code (" + r.status + ")");
    return;
  }
  returnToApp(r.payload?.code);
}

async function signInWithPasskey() {
  say("waiting for your passkey…");
  const options = await post("/api/auth/passkey/login/options", {});
  if (!options.ok) {
    const code = options.payload?.error;
    if (code === "no_passkeys") {
      say("Passkeys need the Hub's domain name (not an IP address).");
    } else if (code === "rate_limited") {
      say("Too many tries. Wait a few minutes, then try again.");
    } else if (options.status >= 500 || code === "internal_error") {
      say("The Hub ran into a server error starting passkey sign-in. Try again.");
    } else {
      say("Couldn't start passkey sign-in (" + options.status + ").");
    }
    return;
  }
  const ceremony = options.payload?.ceremony;
  const request = options.payload?.options;
  if (typeof ceremony !== "string" || !request) {
    say("the Hub sent no passkey options");
    return;
  }
  const publicKey = {
    ...request,
    challenge: base64ToBytes(request.challenge),
    allowCredentials: (request.allowCredentials ?? []).map((c) => ({
      ...c,
      id: base64ToBytes(c.id),
    })),
  };
  let credential;
  try {
    credential = await navigator.credentials.get({ publicKey });
  } catch (err) {
    const name = err && typeof err === "object" ? String(err.name ?? "") : "";
    if (name === "NotSupportedError") {
      say("This browser can't use passkeys here.");
    } else if (name === "SecurityError") {
      say("Passkeys aren't allowed on this address.");
    } else {
      say("the passkey was cancelled");
    }
    return;
  }
  if (!credential) {
    say("No passkey was selected. Try again.");
    return;
  }
  const response = {
    id: credential.id,
    rawId: bytesToBase64(credential.rawId),
    type: credential.type,
    authenticatorAttachment: credential.authenticatorAttachment ?? undefined,
    clientExtensionResults: credential.getClientExtensionResults(),
    response: {
      clientDataJSON: bytesToBase64(credential.response.clientDataJSON),
      authenticatorData: bytesToBase64(credential.response.authenticatorData),
      signature: bytesToBase64(credential.response.signature),
      userHandle: credential.response.userHandle
        ? bytesToBase64(credential.response.userHandle)
        : undefined,
    },
  };
  const verified = await post("/api/auth/passkey/login/verify", {
    ceremony,
    response,
    ...(reauth ? { app: { state, challenge } } : {}),
  });
  if (!verified.ok) {
    say("the Hub refused the passkey (" + verified.status + ")");
    return;
  }
  if (reauth) returnToApp(verified.payload?.code);
  else await backToApp();
}

async function signInWithPassword(event) {
  event.preventDefault();
  const loginName = document.getElementById("login").value.trim();
  const password = document.getElementById("pass").value;
  const totp = document.getElementById("totp").value.trim();
  if (!loginName || !password) {
    say("a login name and a password are needed");
    return;
  }
  say("signing in…");
  const r = await post("/api/auth/login", {
    loginName,
    password,
    ...(totp ? { totp } : {}),
  });
  if (!r.ok) {
    say(
      r.payload?.error === "totp_required"
        ? "that code was not accepted"
        : "the Hub refused the sign-in",
    );
    return;
  }
  if (r.payload?.mustChangePassword) {
    say("You must change your temporary password first. Redirecting…");
    const returnTo = encodeURIComponent(location.pathname + location.search);
    location.replace("/?returnTo=" + returnTo);
    return;
  }
  await backToApp();
}

async function promptForPasskey() {
  passkeyButton.disabled = true;
  try {
    await signInWithPasskey();
  } catch {
    say("Could not verify the passkey. Try again.");
  } finally {
    passkeyButton.disabled = false;
  }
}

passkeyButton.addEventListener("click", promptForPasskey);
form?.addEventListener("submit", (event) => {
  void signInWithPassword(event);
});

(async () => {
  if (reauth) {
    await promptForPasskey();
    return;
  }
  const r = await fetch("/api/auth/state", { credentials: "same-origin" });
  const s = await r.json().catch(() => ({}));
  if (s?.signedIn) {
    if (s.mustChangePassword) {
      say("You must change your temporary password first. Redirecting…");
      const returnTo = encodeURIComponent(location.pathname + location.search);
      location.replace("/?returnTo=" + returnTo);
      return;
    }
    await backToApp();
    return;
  }
  if (s?.claimed === false) {
    say("this Hub has no owner yet");
    passkeyButton.disabled = true;
    return;
  }
  say("sign in to continue");
})();
`;
