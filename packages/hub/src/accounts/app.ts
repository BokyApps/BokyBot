/**
 * The app sign-in flow (U-21): the other half of the mobile app's browser sign-in.
 *
 * The app cannot do passkeys itself: iOS fixes the relying-party id at build time and
 * Android needs the app's signing key in the Hub's `assetlinks.json`, which a Play-signed
 * and an F-Droid-signed build do not share (S-04 §2). So the app opens the Hub's own login
 * page in the **system browser**, where passkeys work for any host name, and the Hub sends
 * the app back a one-time code over the app's custom scheme.
 *
 * The flow, in three steps:
 *
 * 1. `GET /app/login` — a page the Hub serves, with the app's `state` and its callback
 *    scheme in the query. It signs a person in (a passkey, or a password) with the Hub's
 *    own endpoints, so the page ends up with the Hub's session cookie.
 * 2. `POST /api/auth/app/code` — the signed-in page asks for a one-time code bound to that
 *    `state`. The Hub remembers the code for five minutes; the page then redirects to
 *    `bokybot://auth?code=…&state=…`.
 * 3. `POST /api/auth/app/exchange` — the app posts the code and gets a **session token**,
 *    which it keeps in the platform's secure store. The token is a normal Hub session: it
 *    signs the app's WebSocket in (`client.auth { method: "session", token }`) and ends
 *    when the session ends.
 *
 * The code is the only credential in step 3, so that route is the one place a request may
 * come from outside the Hub's own page (a native app sends no `Origin`); the cookie is
 * never what it authenticates.
 *
 * The codes live in memory: they are short-lived and single-use, and a Hub restart in the
 * middle of a sign-in means the app asks again. The `redirect` the app asks for is not
 * trusted: only the pinned `bokybot://auth` scheme is ever redirected to.
 */
import { createHash, randomBytes } from "node:crypto";
import type { UserId } from "@bokybot/protocol";
import type { Context } from "hono";
import type { HubApp, HubEnv } from "../http.ts";
import type { Logger } from "../log.ts";
import { readSessionCookie } from "./cookie.ts";
import type { Accounts } from "./service.ts";

/** The scheme the app comes back to. Pinned: the Hub never redirects anywhere else. */
export const APP_CALLBACK_URL = "bokybot://auth";

/** How long a one-time code may be exchanged. */
export const APP_CODE_TTL_MS = 5 * 60_000;
/** How many codes may wait at once; the oldest goes when there are more. */
export const MAX_PENDING_CODES = 100;

const NO_STORE = { "cache-control": "no-store" };
/** The state the app generates: it must survive the round trip through the browser. */
const STATE = /^[A-Za-z0-9_-]{16,128}$/;
/** The one-time code the Hub mints. */
const CODE = /^[A-Za-z0-9_-]{16,512}$/;

export interface PendingCode {
  userId: UserId;
  state: string;
  expiresAt: number;
  challenge?: string;
}

/**
 * The one-time codes waiting to be exchanged. In memory, single use, and short-lived.
 */
export class AppCodes {
  readonly #pending = new Map<string, PendingCode>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  /** A fresh code for `userId`, bound to the `state` the app generated. */
  issue(userId: UserId, state: string, challenge?: string): string {
    while (this.#pending.size >= MAX_PENDING_CODES) {
      const oldest = this.#pending.keys().next();
      if (oldest.done) break;
      this.#pending.delete(oldest.value);
    }
    const code = randomBytes(32).toString("base64url");
    this.#pending.set(code, {
      userId,
      state,
      ...(challenge ? { challenge } : {}),
      expiresAt: this.#now() + APP_CODE_TTL_MS,
    });
    return code;
  }

  /** The code's record, spent: a code works once, and an expired one never works. */
  take(code: string): PendingCode | null {
    const found = this.#pending.get(code);
    if (found === undefined) return null;
    this.#pending.delete(code);
    if (found.expiresAt <= this.#now()) return null;
    return found;
  }

  /** How many codes are waiting. For tests. */
  get size(): number {
    return this.#pending.size;
  }
}

export interface AppLoginRoutesOptions {
  accounts: Accounts;
  logger: Logger;
  /** Injected in tests, so a code's life does not depend on the clock. */
  now?: () => number;
  /** The app's callback scheme. Only this one is ever redirected to. */
  callbackUrl?: string;
}

/** `/app/login` and `/api/auth/app/*`. Mount with `startHub(config, { routes })`. */
export function appLoginRoutes(options: AppLoginRoutesOptions) {
  const { accounts, logger } = options;
  const codes = new AppCodes(options.now);
  const callbackUrl = options.callbackUrl ?? APP_CALLBACK_URL;

  const body = async (
    c: Context<HubEnv>,
  ): Promise<Record<string, unknown> | null> => {
    if (!c.req.header("content-type")?.startsWith("application/json"))
      return null;
    try {
      const v: unknown = await c.req.json();
      return v && typeof v === "object" && !Array.isArray(v)
        ? (v as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  };

  return (app: HubApp) => {
    app.get("/app/login", (c) => {
      const state = c.req.query("state") ?? "";
      const redirect = c.req.query("redirect") ?? "";
      if (!STATE.test(state))
        return c.text("this sign-in link is not valid", 400, NO_STORE);
      // The app asks where to return to; only the pinned scheme is ever used, so a link
      // cannot turn the Hub into a redirector to somewhere else.
      if (redirect !== callbackUrl)
        return c.text("this sign-in link is not for this app", 400, NO_STORE);
      return c.html(loginPage(callbackUrl), 200, NO_STORE);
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
      const userId = token ? accounts.sessionUser(token) : null;
      if (!userId) return c.json({ error: "signed_out" }, 401, NO_STORE);
      const b = await body(c);
      const state = typeof b?.state === "string" ? b.state : "";
      if (!STATE.test(state))
        return c.json({ error: "invalid" }, 400, NO_STORE);
      const challenge = b?.challenge;
      if (
        challenge !== undefined &&
        (typeof challenge !== "string" ||
          !/^[A-Za-z0-9_-]{43}$/.test(challenge))
      )
        return c.json({ error: "invalid" }, 400, NO_STORE);
      const code = codes.issue(userId, state, challenge as string | undefined);
      logger.info("the app asked for a sign-in code", { userId });
      return c.json({ code, state }, 200, NO_STORE);
    });

    app.post("/api/auth/app/exchange", async (c) => {
      const b = await body(c);
      const code = typeof b?.code === "string" ? b.code : "";
      if (!CODE.test(code)) return c.json({ error: "invalid" }, 400, NO_STORE);
      const pending = codes.take(code);
      if (!pending) return c.json({ error: "invalid" }, 400, NO_STORE);
      // U-21: a callback intercepted by another Android app is useless without the verifier.
      const verifier = b?.verifier;
      // AA-01 (Sol's review): an app that sends a verifier started a PKCE sign-in, so its code
      // must carry a challenge. Otherwise an app that intercepted `bokybot://auth` could mint
      // an unchallenged code on its own account, hand it back with the intercepted state, and
      // sign the victim's app into the attacker's account.
      if (!pending.challenge && verifier !== undefined)
        return c.json({ error: "invalid" }, 400, NO_STORE);
      if (pending.challenge) {
        if (
          typeof verifier !== "string" ||
          !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) ||
          createHash("sha256").update(verifier).digest("base64url") !==
            pending.challenge
        )
          return c.json({ error: "invalid" }, 400, NO_STORE);
      }
      const token = accounts.startSession(
        pending.userId,
        c.req.header("user-agent") ?? null,
      );
      logger.info("the app exchanged a sign-in code", {
        userId: pending.userId,
      });
      return c.json({ token }, 200, NO_STORE);
    });
  };
}

/**
 * The sign-in page. It is the Hub's own page, so the session cookie it gets is a normal
 * Hub session; the page's only job is to sign in and hand the app a one-time code.
 *
 * The Hub's CSP allows no inline script and no inline style, so the page loads its script
 * and its stylesheet from the Hub itself.
 */
function loginPage(callbackUrl: string): string {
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
      <form id="password">
        <label for="login">Login name</label>
        <input id="login" name="login" autocomplete="username" />
        <label for="pass">Password</label>
        <input id="pass" name="pass" type="password" autocomplete="current-password" />
        <label for="totp">Code (if you have one)</label>
        <input id="totp" name="totp" inputmode="numeric" autocomplete="one-time-code" />
        <button type="submit">Sign in</button>
      </form>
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

/**
 * The page's script. It signs in with the Hub's own endpoints (the same ones the web UI
 * uses), then asks for a one-time code and hands it to the app.
 *
 * The WebAuthn options arrive as base64url strings and go back as base64url strings, which
 * every browser understands — the newer `parseRequestOptionsFromJSON` does not.
 */
const LOGIN_JS = `const params = new URLSearchParams(location.search);
const state = params.get("state") ?? "";
const challenge = params.get("challenge") ?? undefined;
const meta = document.querySelector('meta[name="boky-callback"]');
const callback = meta?.content ?? "bokybot://auth";
const status = document.getElementById("status");
const passkeyButton = document.getElementById("passkey");
const form = document.getElementById("password");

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

/** The app gets the code and goes back to it. */
async function backToApp() {
  const r = await post("/api/auth/app/code", { state, challenge });
  if (!r.ok) {
    say("the Hub refused to make a sign-in code (" + r.status + ")");
    return;
  }
  const code = r.payload?.code;
  if (typeof code !== "string" || code === "") {
    say("the Hub sent no sign-in code");
    return;
  }
  const url = new URL(callback);
  url.searchParams.set("code", code);
  url.searchParams.set(
    "state",
    typeof r.payload?.state === "string" ? r.payload.state : state,
  );
  location.replace(url.toString());
}

async function signInWithPasskey() {
  say("waiting for your passkey…");
  const options = await post("/api/auth/passkey/login/options", {});
  if (!options.ok) {
    say("this Hub has no passkeys here (" + options.status + ")");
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
  } catch {
    say("the passkey was cancelled");
    return;
  }
  if (!credential) {
    say("the passkey was cancelled");
    return;
  }
  const response = {
    id: credential.id,
    rawId: bytesToBase64(credential.rawId),
    type: credential.type,
    authenticatorAttachment: credential.authenticatorAttachment ?? undefined,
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
  });
  if (!verified.ok) {
    say("the Hub refused the passkey (" + verified.status + ")");
    return;
  }
  await backToApp();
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
  await backToApp();
}

passkeyButton?.addEventListener("click", () => {
  void signInWithPasskey();
});
form?.addEventListener("submit", (event) => {
  void signInWithPassword(event);
});

(async () => {
  const r = await fetch("/api/auth/state", { credentials: "same-origin" });
  const s = await r.json().catch(() => ({}));
  if (s?.signedIn) {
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
