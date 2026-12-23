/**
 * D-02: the container the Hub ships in, checked where it can be checked without Docker.
 *
 * These are the security properties D-02 promises — non-root, loopback-only publishing, a
 * writeable `/data`, no Docker socket, no baked-in secret, a health check — asserted against the
 * two files themselves, so they hold on a machine that has no Docker at all (which is every CI
 * runner until D-01 lands).
 *
 * The *real* proof is `deploy/verify-image.sh`: it builds the image, runs it, and talks to it.
 * This suite is what runs on every `bun test`.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadConfig } from "@bokybot/hub";
import { commandcodeSupported } from "../../packages/hub/src/runtimes/commandcode.ts";

const root = join(import.meta.dir, "..", "..");
const dockerfile = readFileSync(join(root, "deploy", "Dockerfile"), "utf8");
const composeText = readFileSync(
  join(root, "deploy", "docker-compose.yml"),
  "utf8",
);
const compose = Bun.YAML.parse(composeText) as unknown;

/** A YAML mapping, or a loud failure naming what was expected. */
function mapping(value: unknown, what: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${what} should be a mapping`);
  }
  return value as Record<string, unknown>;
}

function sequence(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${what} should be a list`);
  return value;
}

const service = mapping(mapping(compose, "compose").services, "services");
const hub = mapping(service.hub, "services.hub");
const environment = mapping(hub.environment, "services.hub.environment");

/** The Dockerfile's stages, in order, as their raw text. */
const stages = dockerfile
  .split(/^FROM /m)
  .slice(1)
  .map((chunk) => `FROM ${chunk}`);
const runtime = stages.at(-1) ?? "";

describe("the Dockerfile", () => {
  test("builds in stages, and only the build stage installs anything", () => {
    expect(stages.length).toBeGreaterThanOrEqual(2);
    const build = stages[0] ?? "";
    expect(build).toContain("bun install --frozen-lockfile");
    // The runtime stage must not install: no package manager work, no node_modules, no sources
    // it does not need. It gets a bundle and the built UI.
    expect(runtime).not.toContain("bun install");
    expect(runtime).not.toContain("node_modules");
    expect(runtime).not.toContain("COPY packages ./packages");
  });

  test("pins its base images instead of tracking `latest`", () => {
    for (const stage of stages) {
      const image = (stage.match(/^FROM\s+(\S+)/) ?? [])[1] ?? "";
      expect(image).not.toContain(":latest");
      // A version tag, or (stronger, and what D-12 will ship) a digest pin. Either is a pin; a
      // floating tag is not.
      expect(image).toMatch(
        /^oven\/bun:\d+\.\d+\.\d+-[a-z]+(@sha256:[0-9a-f]{64})?$/,
      );
    }
  });

  test("runs as an unprivileged user, and says so before the entrypoint", () => {
    // The *last* `USER` is what the image runs as, so a later `USER 0` must not slip past.
    const users = [...dockerfile.matchAll(/^USER\s+(\S+)\s*$/gm)].map(
      (m) => m[1],
    );
    expect(users.length).toBeGreaterThan(0);
    expect(users.at(-1)).toBe("bun");
    for (const user of users) {
      expect(user).not.toMatch(/^(0|0:0|root|root:root)$/);
    }
    const user = dockerfile.search(/^USER\s+bun\s*$/m);
    const entry = dockerfile.search(/^ENTRYPOINT\b/m);
    expect(entry).toBeGreaterThan(user);
  });

  test("gives that user the data directory before switching to it", () => {
    expect(dockerfile).toContain("chown bun:bun /data");
    expect(dockerfile).toMatch(/VOLUME \["\/data"\]/);
    expect(dockerfile).toContain("BOKY_DATA_DIR=/data");
    // `chown` after `USER bun` cannot work: the build would fail trying to chown as uid 1000.
    const chown = dockerfile.indexOf("chown bun:bun /data");
    const user = dockerfile.search(/^USER\s+bun\s*$/m);
    expect(user).toBeGreaterThan(chown);
  });

  test("declares a health check against the Hub's own endpoint, on its configured port", () => {
    expect(dockerfile).toContain("HEALTHCHECK");
    expect(dockerfile).toContain("/healthz");
    // The port comes from the environment, so retargeting it to a literal would be a second
    // place to keep in step with the publish.
    const health = dockerfile.slice(dockerfile.indexOf("HEALTHCHECK"));
    expect(health).toContain("BOKY_PORT");
    expect(health).not.toMatch(/:8080\/healthz/);
    // Nothing writes /data at boot, so an unwritable volume must fail the health check rather
    // than surface at the first write.
    expect(health).toContain("W_OK");
  });

  test("bakes in no credential", () => {
    // The Hub generates its own token and prints it once. An image that carried one would ship
    // the same secret to every deployment.
    expect(dockerfile).not.toContain("BOKY_TOKEN");
    // And nothing else credential-shaped either: grepping for one name would miss the next.
    const named = [...dockerfile.matchAll(/^(?:ENV|ARG)\s+([A-Z0-9_]+)/gm)].map(
      (m) => m[1] ?? "",
    );
    for (const name of named) {
      expect(name).not.toMatch(
        /TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_?KEY/,
      );
    }
  });

  test("suppresses managed CLI self-updaters container-wide in the runtime stage", () => {
    expect(runtime).toContain("AGY_CLI_DISABLE_AUTO_UPDATE=1");
    expect(runtime).toContain("DISABLE_AUTOUPDATER=1");
    expect(runtime).toContain("COMMANDCODE_SKIP_UPDATES=1");
  });

  test("pins Command Code to an exact supported version with --ignore-scripts", () => {
    const match =
      /npm install -g --ignore-scripts command-code@(\d+\.\d+\.\d+)(?=\s)/.exec(
        runtime,
      );
    expect(match?.[1]).toBeDefined();
    expect(commandcodeSupported(match?.[1])).toBe(true);
  });

  test("copies only workspace package.json manifests before bun install so native/Android edits do not bust the install cache", () => {
    const build = stages[0] ?? "";
    const installMatch =
      /^RUN\s+(?:--mount=\S+\s+)*(?:\\\n\s*)*(?:[^\n]*\n\s*&&\s*)*bun install --frozen-lockfile/m.exec(
        build,
      );
    const installIdx = installMatch?.index ?? -1;
    expect(installIdx).toBeGreaterThan(0);
    const beforeInstall = build.slice(0, installIdx);
    const afterInstall = build.slice(installIdx);

    // Copying whole `apps/` before `bun install` invalidates the 409-package install layer on
    // every Android/desktop/mobile source edit.
    expect(beforeInstall).not.toMatch(/^COPY\s+apps\s+/m);
    expect(build).not.toMatch(/^COPY\s+apps\/android\/(?!package\.json\b)/m);

    // Every workspace package.json under packages/ and apps/ must be copied before bun install
    // so `bun install --frozen-lockfile` resolves the full workspace cleanly.
    for (const dir of ["packages", "apps"] as const) {
      for (const entry of readdirSync(join(root, dir), {
        withFileTypes: true,
      })) {
        if (!entry.isDirectory()) continue;
        const manifest = `${dir}/${entry.name}/package.json`;
        if (!existsSync(join(root, manifest))) continue;
        expect(beforeInstall).toContain(
          `COPY ${manifest} ${dir}/${entry.name}/`,
        );
      }
    }

    // `@bokybot/ui` imports `@bokybot/desktop` (`apps/desktop/src`), so desktop TS sources are
    // copied only after `bun install`.
    expect(afterInstall).toContain("COPY apps/desktop/src ./apps/desktop/src");
  });

  test("bundles optional Android APKs cleanly into /app/android with BOKY_ANDROID_DIR default", () => {
    expect(existsSync(join(root, "deploy", "android", ".gitkeep"))).toBe(true);
    expect(dockerfile).toContain("COPY deploy/android /tmp/android-src");
    expect(dockerfile).toContain(
      "bokybot.apk bokybot-play.apk bokybot-foss.apk",
    );
    expect(dockerfile).toContain("! -L");
    expect(runtime).toContain("BOKY_ANDROID_DIR=/app/android");
    expect(runtime).toContain("COPY --from=android /app/android /app/android");
  });

  test("bundles hub with optional baileys externals and stages baileys-core WASM + notices via Bun.resolveSync", () => {
    const build = stages[0] ?? "";
    const hubBuildLine =
      build
        .split("\n")
        .find((line) => line.includes("bun build packages/hub/src/main.ts")) ??
      "";
    for (const ext of [
      "better-sqlite3",
      "sharp",
      "jimp",
      "audio-decode",
      "link-preview-js",
    ]) {
      expect(hubBuildLine).toContain(`--external ${ext}`);
    }
    expect(build).not.toContain("/app/node_modules/baileys-core");
    expect(build).toContain('Bun.resolveSync("baileys/package.json"');
    expect(build).toContain('Bun.resolveSync("baileys-core/package.json"');
    expect(build).toContain("THIRD_PARTY_LICENSES.md");
    expect(build).toContain("/out/app/wasm");
    expect(runtime).toContain("COPY --from=build /out/ /");
    expect(hubBuildLine).toContain("--minify");

    // Verify the exact Bun.resolveSync path resolution succeeds in this workspace's node_modules.
    const baileysPkg = Bun.resolveSync(
      "baileys/package.json",
      join(root, "packages", "hub"),
    );
    const coreDir = dirname(
      Bun.resolveSync("baileys-core/package.json", dirname(baileysPkg)),
    );
    expect(existsSync(join(coreDir, "dist", "wasm", "simd.wasm"))).toBe(true);
    expect(existsSync(join(coreDir, "dist", "wasm", "nosimd.wasm"))).toBe(true);
    expect(existsSync(join(coreDir, "THIRD_PARTY_LICENSES.md"))).toBe(true);
  });

  test("decouples all 6 device-node binaries out of the Hub image and keeps static runtime metadata cached above COPY /out/", () => {
    // Device-node binaries ship via GitHub Releases (`vX.Y.Z` + rolling `node-edge`), never
    // compiled or baked into the Hub image.
    expect(dockerfile).not.toContain("BOKY_NODE_TARGETS");
    expect(dockerfile).not.toContain("bokybot-node-linux-x64");
    expect(runtime).not.toContain("/app/node");
    expect(runtime).not.toContain("BOKY_NODE_DIR=");

    // Static runtime metadata must precede `COPY --from=build /out/ /` so incremental builds
    // and GHCR pulls hit cached base layers instead of committing 6+ metadata steps per build.
    const copyOutIdx = runtime.search(/^COPY --from=build \/out\/ \/$/m);
    expect(copyOutIdx).toBeGreaterThan(0);
    expect(runtime.search(/^USER\s+bun\s*$/m)).toBeLessThan(copyOutIdx);
    expect(runtime.indexOf('VOLUME ["/data"]')).toBeLessThan(copyOutIdx);
    expect(runtime.indexOf("EXPOSE 8080")).toBeLessThan(copyOutIdx);
    expect(runtime.indexOf("HEALTHCHECK")).toBeLessThan(copyOutIdx);
    expect(runtime.search(/^ENTRYPOINT\b/m)).toBeLessThan(copyOutIdx);
  });

  test("ships a pinned rolling node-edge GitHub Actions workflow for all 6 node targets", () => {
    const wfPath = join(root, ".github", "workflows", "publish-nodes.yml");
    expect(existsSync(wfPath)).toBe(true);
    const wf = readFileSync(wfPath, "utf8");
    expect(wf).toContain("node-edge");
    expect(wf).toContain("NODE-RELEASE.json");
    expect(wf).toContain("SHA256SUMS");
    expect(wf).toContain("grep-probe");
    for (const name of [
      "bokybot-node-linux-x64",
      "bokybot-node-linux-arm64",
      "bokybot-node-windows-x64.exe",
      "bokybot-node-windows-arm64.exe",
      "bokybot-node-darwin-arm64",
      "bokybot-node-darwin-x64",
    ]) {
      expect(wf).toContain(name);
    }
    // SEC-02: every `uses:` must be pinned to a full 40-char commit SHA.
    const uses = [...wf.matchAll(/^\s*-\s*uses:\s*(\S+)/gm)].map((m) => m[1]);
    expect(uses.length).toBeGreaterThan(0);
    for (const ref of uses) {
      expect(ref).toMatch(/@[0-9a-f]{40}$/);
    }
  });
});

describe("docker-compose.yml", () => {
  test("publishes the Hub on loopback only", () => {
    const ports = sequence(hub.ports, "ports").map(String);
    expect(ports).toHaveLength(1);
    const published = ports[0] ?? "";
    // host:published:container. A bare "8080:8080" would bind every interface.
    expect(published).toMatch(
      /^127\.0\.0\.1:(\$\{BOKY_HOST_PORT:-\d+\}|\d+):8080$/,
    );
    expect(published).not.toContain("0.0.0.0");
  });

  test("binds every interface inside the container, which is why the host one matters", () => {
    // The two together are the property: inside the container it must be 0.0.0.0 for the
    // published port to reach it; on the host, that publish is the loopback rule above.
    expect(environment.BOKY_HOST).toBe("0.0.0.0");
    expect(environment.BOKY_TLS_TERMINATED_UPSTREAM).toBe("1");
  });

  test("allows only localhost origins by default, and never a wildcard", () => {
    const origins = String(environment.BOKY_ALLOWED_ORIGINS);
    expect(origins).toContain("http://localhost:");
    expect(origins).toContain("http://127.0.0.1:");
    // A wildcard origin would let any site drive the Hub in the operator's browser.
    expect(origins).not.toContain("*");
    expect(origins.split(",")).toHaveLength(2);
  });

  test("the allowed origins follow the published host port", () => {
    // If one used a literal port and the other a variable, changing the published port would
    // silently break the browser's origin check.
    const published = String(sequence(hub.ports, "ports")[0]);
    const hostPort = published.split(":")[1] ?? "";
    const origins = String(environment.BOKY_ALLOWED_ORIGINS);
    expect(hostPort).not.toBe("");
    expect(origins).toContain(hostPort);
  });

  test("takes the token from the environment rather than the file", () => {
    expect(String(environment.BOKY_TOKEN)).toContain("BOKY_TOKEN");
    expect(composeText).not.toMatch(/BOKY_TOKEN:\s*[A-Za-z0-9_-]{16,}/);
  });

  test("the memory profile's key is optional at load, so it cannot break a plain install", () => {
    const hindsight = mapping(service.hindsight, "services.hindsight");
    const env = mapping(
      hindsight.environment,
      "services.hindsight.environment",
    );
    // Compose interpolates the whole file, not only the active profile, so a `${VAR:?}` in this
    // service would make `docker compose up -d` (no --profile memory, and what install.sh runs)
    // fail before anything starts. The Hub enforces the key itself when Hindsight is used
    // (config.ts:605), so compose passes it through empty.
    expect(String(env.HINDSIGHT_API_TENANT_API_KEY)).toBe(
      `\${HINDSIGHT_API_KEY:-}`,
    );
    expect(composeText).not.toMatch(/\$\{[A-Z0-9_]+:\?/);
  });

  test("Hindsight's extraction model is the operator's choice, with a default and no restriction", () => {
    const hindsight = mapping(service.hindsight, "services.hindsight");
    const env = mapping(
      hindsight.environment,
      "services.hindsight.environment",
    );
    // Sarel, 2026-10-12 (decisions.md): any model may be picked, a reasoning one included; a
    // non-reasoning model is only recommended. A `:?` or a hard-coded value would take that away.
    expect(String(env.HINDSIGHT_API_LLM_MODEL)).toBe(
      `\${HINDSIGHT_LLM_MODEL:-gpt-5-mini}`,
    );
  });

  test("the Hub sees the extraction model too, so it can validate and disclose it (M-06)", () => {
    const hindsight = mapping(service.hindsight, "services.hindsight");
    const env = mapping(
      hindsight.environment,
      "services.hindsight.environment",
    );
    const hubEnv = mapping(hub.environment, "services.hub.environment");
    // Same names as the Hindsight service above: one operator setting, read by both.
    expect(String(hubEnv.HINDSIGHT_LLM_PROVIDER)).toBe(
      `\${HINDSIGHT_LLM_PROVIDER:-}`,
    );
    expect(String(hubEnv.HINDSIGHT_LLM_MODEL)).toBe(
      `\${HINDSIGHT_LLM_MODEL:-}`,
    );
    expect(String(env.HINDSIGHT_API_LLM_PROVIDER)).toBe(
      `\${HINDSIGHT_LLM_PROVIDER:-openai}`,
    );
    // The compose `:-` defaults and the schema defaults are one value, so they can't drift
    // (review finding 4): the Hub's disclosure is only true while they match.
    const memory = loadConfig({
      BOKY_HINDSIGHT_URL: "http://127.0.0.1:8888",
    }).memory;
    if (memory?.provider !== "hindsight") {
      throw new Error("memory should be hindsight");
    }
    expect(String(env.HINDSIGHT_API_LLM_PROVIDER)).toBe(
      `\${HINDSIGHT_LLM_PROVIDER:-${memory.llmProvider}}`,
    );
    expect(String(env.HINDSIGHT_API_LLM_MODEL)).toBe(
      `\${HINDSIGHT_LLM_MODEL:-${memory.llmModel}}`,
    );
  });

  test("keeps its state on a named volume at /data", () => {
    const volumes = sequence(hub.volumes, "volumes").map(String);
    expect(volumes).toContain("hub-data:/data");
    const declared = mapping(mapping(compose, "compose").volumes, "volumes");
    expect(Object.keys(declared)).toContain("hub-data");
  });

  test("restarts, and cannot gain privileges", () => {
    expect(hub.restart).toBe("unless-stopped");
    expect(sequence(hub.security_opt, "security_opt").map(String)).toContain(
      "no-new-privileges:true",
    );
  });

  test("cannot gain capabilities or devices", () => {
    // `cap_add`/`devices` are how a container gets a capability back without `privileged`.
    expect(hub.cap_add).toBeUndefined();
    expect(hub.devices).toBeUndefined();
    if (hub.cap_drop !== undefined) {
      expect(sequence(hub.cap_drop, "cap_drop").length).toBeGreaterThan(0);
    }
  });

  test("does not hand the Hub the host", () => {
    for (const text of [composeText, dockerfile]) {
      expect(text).not.toContain("docker.sock");
    }
    expect(hub.privileged).toBeUndefined();
    expect(hub.network_mode).toBeUndefined();
    expect(hub.pid).toBeUndefined();
  });

  test("builds the image from this repository, not a floating one", () => {
    const build = mapping(hub.build, "build");
    expect(build.context).toBe("..");
    expect(build.dockerfile).toBe("deploy/Dockerfile");
  });
});
