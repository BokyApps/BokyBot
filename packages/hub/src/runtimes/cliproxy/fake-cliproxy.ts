/**
 * OB-25 test double: a stand-in `cli-proxy-api` the supervisor can spawn
 * (`bun fake-cliproxy.ts -config <path>`). It reads the Hub-written config the way the
 * real proxy does and mirrors the behaviour the Hub relies on, as observed on v8.0.55:
 * `GET /` answers 200, `/v1/*` needs the access key (bearer or `x-api-key`),
 * `/v8/management/*` needs the management key.
 *
 * Knobs (environment): `FAKE_CLIPROXY_PRINT_KEYS=1` prints both keys to stdout, as a
 * careless binary might (`FAKE_CLIPROXY_PAD=<n>` puts n characters before each); `FAKE_CLIPROXY_EXIT_MS=<n>` exits with code 3 after n ms;
 * `FAKE_CLIPROXY_CREDENTIALS` is the JSON the management `credentials` list returns;
 * `FAKE_CLIPROXY_PID_FILE` gets this process's pid.
 */
import { readFileSync, writeFileSync } from "node:fs";

const at = process.argv.indexOf("-config");
const path = process.argv[at + 1];
if (at < 0 || !path) {
  process.stderr.write("usage: fake-cliproxy -config <path>\n");
  process.exit(2);
}
const yaml = readFileSync(path, "utf8");
const field = (re: RegExp) => {
  const m = yaml.match(re);
  if (!m?.[1]) {
    process.stderr.write("bad config\n");
    process.exit(2);
  }
  return JSON.parse(m[1]) as string;
};
const host = field(/^ {2}host: (".*")$/m);
const port = Number(yaml.match(/^ {2}port: (\d+)$/m)?.[1]);
const accessKey = field(/^ {4}- (".*")$/m);
const managementKey = field(/^ {2}secret-key: (".*")$/m);

if (process.env.FAKE_CLIPROXY_PRINT_KEYS === "1") {
  // `FAKE_CLIPROXY_PAD=<n>` puts n filler characters before each key, to test where a
  // log line is cut.
  const pad = "x".repeat(Number(process.env.FAKE_CLIPROXY_PAD ?? "0"));
  process.stdout.write(`access=${accessKey} management=${managementKey}\n`);
  process.stdout.write(`${pad}${accessKey}\n${pad}${managementKey}\n`);
}
if (process.env.FAKE_CLIPROXY_PID_FILE)
  writeFileSync(process.env.FAKE_CLIPROXY_PID_FILE, `${process.pid}\n`);
// `FAKE_CLIPROXY_RUNS=<file>` counts spawns; `FAKE_CLIPROXY_DOWN_RUNS=2,3` exits those
// spawns at once (never ready); `FAKE_CLIPROXY_EXIT_RUNS=1` limits the EXIT_MS crash.
let run = 1;
if (process.env.FAKE_CLIPROXY_RUNS) {
  const file = process.env.FAKE_CLIPROXY_RUNS;
  try {
    run = Number(readFileSync(file, "utf8")) + 1;
  } catch {
    run = 1;
  }
  writeFileSync(file, String(run));
}
const listed = (name: string) =>
  (process.env[name] ?? "").split(",").filter(Boolean).map(Number);
if (listed("FAKE_CLIPROXY_DOWN_RUNS").includes(run)) process.exit(4);
const exitMs = Number(process.env.FAKE_CLIPROXY_EXIT_MS ?? "0");
const exitRuns = listed("FAKE_CLIPROXY_EXIT_RUNS");
if (exitMs > 0 && (exitRuns.length === 0 || exitRuns.includes(run)))
  setTimeout(() => process.exit(3), exitMs);

const bearer = (req: Request) =>
  req.headers.get("authorization")?.replace(/^Bearer /, "") ??
  req.headers.get("x-api-key") ??
  null;

Bun.serve({
  hostname: host,
  port,
  fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/") return new Response("ok");
    if (url.pathname.startsWith("/v1/")) {
      if (bearer(req) !== accessKey)
        return Response.json({ error: "Invalid API key" }, { status: 401 });
      return Response.json({ data: [], object: "list" });
    }
    if (url.pathname.startsWith("/v8/management/")) {
      const key = req.headers.get("authorization")?.replace(/^Bearer /, "");
      if (key !== managementKey)
        return Response.json(
          { error: "invalid management key" },
          { status: 401 },
        );
      const rest = url.pathname.slice("/v8/management/".length);
      if (rest === "credentials" && req.method === "GET")
        return new Response(
          process.env.FAKE_CLIPROXY_CREDENTIALS ?? '{"files":[]}',
          { headers: { "content-type": "application/json" } },
        );
      if (rest === "oauth/auth-url")
        return Response.json({
          status: "ok",
          state: "0123456789abcdef",
          url: "https://claude.ai/oauth/authorize?state=0123456789abcdef",
        });
      if (rest === "oauth/status") return Response.json({ status: "wait" });
      return Response.json({ status: "ok" });
    }
    return new Response("not found", { status: 404 });
  },
});
process.stdout.write(`API server started successfully on: ${host}:${port}\n`);
