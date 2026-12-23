import type {
  HubUpdatePhase,
  HubUpdateProgress,
  HubUpdateState,
} from "@bokybot/protocol";

export const DEFAULT_STALL_THRESHOLD_MS = 90_000;
export const MAX_RECENT_PROGRESS_LINES = 24;

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ANSI escape stripping
const ANSI_CSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ANSI OSC stripping
const ANSI_OSC_RE = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
const SPOOF_SRC =
  "\\p{Cf}|[\\u{E0100}-\\u{E01EF}]|[\\uFE00-\\uFE0D]|[\\uFE0E\\uFE0F]{2,}";
const SPOOF_RE = new RegExp(SPOOF_SRC, "gu");
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control character stripping
const CTRL_RUN_RE = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]+/g;

const URL_CREDS_RE = /([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/gi;
const AUTH_HEADER_RE =
  /\b(authorization|proxy-authorization|x-api-key|private-token|cookie|set-cookie)\s*:\s*([^\r\n;]+)/gi;
const BEARER_OR_BASIC_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const SECRET_KV_RE =
  /\b([A-Za-z0-9_.-]*(?:token|secret|password|passwd|api[_-]?key|apikey|vault[_-]?key|auth|signature|sig))=("[^"]*"|'[^']*'|[^\s&;"']+)/gi;
const KNOWN_TOKEN_RE =
  /\b(gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{12,}|npm_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b/g;

const PHASE_RANK: Record<HubUpdatePhase, number> = {
  check: 1,
  snapshot: 2,
  transfer: 3,
  restart: 4,
  verify: 5,
};

/** Returns the later of two phases so phase indicators never move backwards. */
export function clampMonotonicPhase(
  candidate: HubUpdatePhase,
  previous?: HubUpdatePhase | null,
): HubUpdatePhase {
  if (!previous) return candidate;
  return PHASE_RANK[candidate] >= PHASE_RANK[previous] ? candidate : previous;
}

function stripSpoofLoop(input: string): string {
  let prev = input;
  for (let i = 0; i < 4; i += 1) {
    const next = prev.replace(SPOOF_RE, "");
    if (next === prev) return next;
    prev = next;
  }
  return prev.replace(SPOOF_RE, "");
}

/**
 * Cleans an updater progress/log line for safe display: strips ANSI escapes,
 * control/spoof characters, and redacts any embedded URL credentials or tokens.
 */
export function sanitizeProgressLine(
  raw: string | null | undefined,
  maxLen = 200,
): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = stripSpoofLoop(
    raw
      .replace(ANSI_OSC_RE, "")
      .replace(ANSI_CSI_RE, "")
      .replace(CTRL_RUN_RE, " "),
  )
    .replace(URL_CREDS_RE, "$1[redacted]@")
    .replace(AUTH_HEADER_RE, "$1: [redacted]")
    .replace(BEARER_OR_BASIC_RE, "$1 [redacted]")
    .replace(SECRET_KV_RE, "$1=[redacted]")
    .replace(KNOWN_TOKEN_RE, "[redacted]")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;
  return cleaned.slice(0, maxLen).trim() || null;
}

/**
 * Clamps a progress percentage to an integer in [0, 100] and guarantees
 * monotonic forward movement against the previous value for the same update.
 */
export function clampMonotonicPercent(
  candidate: number | null | undefined,
  previous = 0,
): number {
  const prev =
    typeof previous === "number" && Number.isFinite(previous)
      ? Math.max(0, Math.min(100, Math.round(previous)))
      : 0;
  if (typeof candidate !== "number" || !Number.isFinite(candidate)) {
    return prev;
  }
  const next = Math.max(0, Math.min(100, Math.round(candidate)));
  return Math.max(prev, next);
}

/** Parses human byte sizes like `12.4MB`, `45.6 MiB`, `800kB`, `1.2GB` into bytes. */
export function parseByteSize(raw: string): number | null {
  const match = /^\s*(\d+(?:\.\d+)?)\s*([kmgt]?i?b)\s*$/i.exec(raw);
  if (!match) return null;
  const val = Number(match[1]);
  if (!Number.isFinite(val) || val < 0) return null;
  const unit = (match[2] ?? "b").toLowerCase();
  const multipliers: Record<string, number> = {
    b: 1,
    kb: 1_000,
    kib: 1_024,
    mb: 1_000_000,
    mib: 1_048_576,
    gb: 1_000_000_000,
    gib: 1_073_741_824,
    tb: 1_000_000_000_000,
    tib: 1_099_511_627_776,
  };
  const mult = multipliers[unit];
  return mult ? val * mult : null;
}

function parseByteRatio(text: string): number | null {
  const match =
    /(\d+(?:\.\d+)?\s*[kmgt]?i?b)\s*\/\s*(\d+(?:\.\d+)?\s*[kmgt]?i?b)/i.exec(
      text,
    );
  if (!match?.[1] || !match[2]) return null;
  const done = parseByteSize(match[1]);
  const total = parseByteSize(match[2]);
  if (done === null || total === null || total <= 0) return null;
  return Math.max(0, Math.min(1, done / total));
}

export interface ParsedProgressSample {
  percent: number;
  phase: HubUpdatePhase;
  detail: string;
}

/**
 * Incremental parser for Docker and Podman `pull` stdout/stderr streams.
 * Maps layer/blob downloads, extraction, config, and manifest writes into
 * monotonic progress within [minPercent, maxPercent] (default 14..80%).
 */
export function createPullProgressTracker(options?: {
  minPercent?: number | undefined;
  maxPercent?: number | undefined;
}) {
  const minPercent = options?.minPercent ?? 14;
  const maxPercent = options?.maxPercent ?? 80;
  const span = Math.max(1, maxPercent - minPercent);

  const layers = new Map<string, number>();
  let percent = minPercent;
  let detail = "Checking for prebuilt image…";
  let sawPodmanManifest = false;

  const computeFromLayers = (
    verb: "Pulling" | "Extracting",
    minExpectedLayers: number,
  ): ParsedProgressSample => {
    const seen = layers.size;
    const denom = Math.max(seen, minExpectedLayers);
    let sum = 0;
    let finished = 0;
    for (const w of layers.values()) {
      sum += w;
      if (w >= 0.99) finished += 1;
    }
    const avg = denom > 0 ? sum / denom : 0;
    // Reserve top 4% of band for config/manifest/verification.
    const rawPct = minPercent + 2 + avg * Math.max(1, span - 6);
    percent = clampMonotonicPercent(Math.min(maxPercent - 2, rawPct), percent);
    const activeLayer = Math.min(
      Math.max(1, finished + (finished < seen ? 1 : 0)),
      denom,
    );
    const pctInPull = Math.max(1, Math.min(99, Math.round(avg * 100)));
    detail = `${verb} image · layer ${activeLayer}/${denom} (${pctInPull}%)`;
    return { percent, phase: "transfer", detail };
  };

  function feed(rawLine: string): ParsedProgressSample | null {
    const line = sanitizeProgressLine(rawLine, 240);
    if (!line) return null;

    // Docker layer lines: `<id>: <state> ...`
    const dockerLayer = /^([0-9a-f]{6,64}):\s+(.+)$/i.exec(line);
    if (dockerLayer?.[1] && dockerLayer[2]) {
      const id = dockerLayer[1].toLowerCase();
      const rest = dockerLayer[2];
      const prev = layers.get(id) ?? 0;
      let next = prev;
      let verb: "Pulling" | "Extracting" = "Pulling";

      if (/^Pull complete\b|^Already exists\b/i.test(rest)) {
        next = 1;
        verb = /Pull complete/i.test(rest) ? "Extracting" : "Pulling";
      } else if (/^Extracting\b/i.test(rest)) {
        verb = "Extracting";
        const ratio = parseByteRatio(rest);
        next = ratio !== null ? 0.74 + ratio * 0.22 : Math.max(prev, 0.85);
      } else if (/^Download complete\b/i.test(rest)) {
        next = Math.max(prev, 0.72);
      } else if (/^Verifying Checksum\b/i.test(rest)) {
        next = Math.max(prev, 0.65);
      } else if (/^Downloading\b/i.test(rest)) {
        const ratio = parseByteRatio(rest);
        next = ratio !== null ? 0.1 + ratio * 0.5 : Math.max(prev, 0.35);
      } else if (/^Pulling fs layer\b|^Waiting\b|^Retrying\b/i.test(rest)) {
        next = Math.max(prev, 0.05);
      } else {
        return null;
      }

      layers.set(id, Math.max(prev, Math.min(1, next)));
      return computeFromLayers(verb, 1);
    }

    // Podman blob lines: `Copying blob sha256:abcd... [===> ] 12.3MiB / 45.6MiB` or `Copying blob abcd done`
    const podmanBlob =
      /^Copying blob\s+(?:sha256:)?([0-9a-f]{6,64})\b(.*)$/i.exec(line);
    if (podmanBlob?.[1]) {
      const id = podmanBlob[1].toLowerCase();
      const rest = podmanBlob[2] ?? "";
      const prev = layers.get(id) ?? 0;
      let next = prev;
      if (/\bdone\b|\bskipped\b/i.test(rest)) {
        next = 1;
      } else {
        const ratio = parseByteRatio(rest);
        next = ratio !== null ? 0.08 + ratio * 0.86 : Math.max(prev, 0.35);
      }
      layers.set(id, Math.max(prev, Math.min(1, next)));
      return computeFromLayers("Pulling", sawPodmanManifest ? layers.size : 6);
    }

    if (/^Copying config\b/i.test(line)) {
      sawPodmanManifest = true;
      percent = clampMonotonicPercent(maxPercent - 5, percent);
      detail = "Pulling image · copying config…";
      return { percent, phase: "transfer", detail };
    }

    if (/^Writing manifest to image destination\b/i.test(line)) {
      sawPodmanManifest = true;
      percent = clampMonotonicPercent(maxPercent - 2, percent);
      detail = "Pulling image · writing manifest…";
      return { percent, phase: "transfer", detail };
    }

    if (
      /^Digest:\s+sha256:/i.test(line) ||
      /^Status:\s+(?:Downloaded newer image|Image is up to date)/i.test(line)
    ) {
      percent = clampMonotonicPercent(maxPercent - 1, percent);
      detail = "Image download complete · verifying…";
      return { percent, phase: "transfer", detail };
    }

    if (
      /^Trying to pull\b|^Getting image source signatures\b|Pulling from /i.test(
        line,
      )
    ) {
      percent = clampMonotonicPercent(minPercent + 1, percent);
      detail = "Pulling prebuilt image…";
      return { percent, phase: "transfer", detail };
    }

    return null;
  }

  return {
    feed,
    current: (): ParsedProgressSample => ({
      percent,
      phase: "transfer",
      detail,
    }),
  };
}

const NODE_TARGETS_EXPECTED = 6;

/**
 * Incremental parser for local fallback updates: `git clone --progress` plus
 * Docker/BuildKit (`#N [stage m/n]`) and Podman (`STEP m/n:`) build streams.
 * Maps progress monotonically into [minPercent, maxPercent] (default 14..80%).
 */
export function createBuildProgressTracker(options?: {
  minPercent?: number | undefined;
  maxPercent?: number | undefined;
}) {
  const minPercent = options?.minPercent ?? 14;
  const maxPercent = options?.maxPercent ?? 80;

  let percent = minPercent;
  let detail = "Preparing local build…";
  const builtNodeTargets = new Set<string>();
  let stageHint: string | null = null;
  let microTicksInPhase = 0;

  const advance = (
    candidate: number,
    nextDetail: string,
  ): ParsedProgressSample => {
    const bounded = Math.min(maxPercent, Math.max(minPercent, candidate));
    percent = clampMonotonicPercent(bounded, percent);
    detail = nextDetail;
    return { percent, phase: "transfer", detail };
  };

  function feed(rawLine: string): ParsedProgressSample | null {
    const line = sanitizeProgressLine(rawLine, 240);
    if (!line) return null;

    // git clone --progress lines
    const recvObj = /Receiving objects:\s*(\d{1,3})%/i.exec(line);
    if (recvObj?.[1]) {
      const p = Math.min(100, Number(recvObj[1]));
      return advance(15 + (p / 100) * 5, `Downloading source · ${p}%`);
    }
    const resolveDeltas = /Resolving deltas:\s*(\d{1,3})%/i.exec(line);
    if (resolveDeltas?.[1]) {
      const p = Math.min(100, Number(resolveDeltas[1]));
      return advance(20 + (p / 100) * 2, `Unpacking source · ${p}%`);
    }

    // BokyBot explicit Dockerfile phase markers
    if (
      line.includes("[boky-build] phase: deps") ||
      line.includes("bun install --frozen-lockfile")
    ) {
      stageHint = "deps";
      microTicksInPhase = 0;
      return advance(26, "Building Hub · installing dependencies");
    }
    if (
      line.includes("[boky-build] phase: nodes") ||
      line.includes("grep-probe")
    ) {
      stageHint = "nodes";
      microTicksInPhase = 0;
      return advance(38, "Building Hub · compiling device nodes");
    }
    const nodeTarget =
      /\b(bokybot-node-(?:linux|windows|darwin)-(?:x64|arm64)(?:\.exe)?)\b/i.exec(
        line,
      );
    if (nodeTarget?.[1]) {
      builtNodeTargets.add(nodeTarget[1].toLowerCase());
      const done = Math.min(NODE_TARGETS_EXPECTED, builtNodeTargets.size);
      const targetPct = 40 + (done / NODE_TARGETS_EXPECTED) * 16;
      return advance(
        targetPct,
        `Building Hub · compiling node binaries (${done}/${NODE_TARGETS_EXPECTED})`,
      );
    }
    if (
      line.includes("[boky-build] phase: bundle") ||
      line.includes("@bokybot/ui build") ||
      /\bvite\s+v?\d+/i.test(line)
    ) {
      stageHint = "bundle";
      microTicksInPhase = 0;
      return advance(60, "Building Hub · bundling web UI & Hub");
    }
    if (/built in \d/i.test(line) && stageHint === "bundle") {
      return advance(67, "Building Hub · packaging Hub runtime");
    }
    if (
      line.includes("[boky-build] phase: runtime") ||
      line.includes("AS runtime") ||
      line.includes("COPY --from=build /out/")
    ) {
      stageHint = "runtime";
      microTicksInPhase = 0;
      return advance(71, "Building Hub · assembling runtime image");
    }

    // Classic Podman / Docker `STEP m/n: ...` or `Step m/n : ...`
    const classicStep = /^STEP\s+(\d+)\/(\d+)\s*:?\s*(.*)$/i.exec(line);
    if (classicStep?.[1] && classicStep[2]) {
      const m = Number(classicStep[1]);
      const n = Number(classicStep[2]);
      if (n > 0 && m >= 1 && m <= n) {
        const mapped = 22 + (m / n) * 55; // 22..77
        return advance(mapped, `Building Hub · step ${m}/${n}`);
      }
    }

    // BuildKit `#12 [build 7/12] RUN ...` or `#4 [2/5] COPY ...`
    const buildkitStep =
      /^#\d+\s+\[(?:([a-z0-9_.-]+)\s+)?(\d+)\/(\d+)\]\s*(.*)$/i.exec(line);
    if (buildkitStep?.[2] && buildkitStep[3]) {
      const stage = (buildkitStep[1] ?? "").toLowerCase();
      const m = Number(buildkitStep[2]);
      const n = Number(buildkitStep[3]);
      if (n > 0 && m >= 1 && m <= n) {
        let mapped: number;
        if (stage === "build") {
          mapped = 22 + (m / n) * 46; // 22..68
        } else if (stage === "android") {
          mapped = 68 + (m / n) * 2; // 68..70
        } else if (stage === "runtime") {
          mapped = 70 + (m / n) * 8; // 70..78
        } else {
          mapped = 22 + (m / n) * 55; // 22..77
        }
        const label = stage
          ? `Building Hub · ${stage} step ${m}/${n}`
          : `Building Hub · step ${m}/${n}`;
        return advance(mapped, label);
      }
    }

    // Finalizing / image commit lines
    if (
      /^COMMIT\b|^Successfully tagged\b|^Successfully built\b|exporting layers|writing image sha256:/i.test(
        line,
      )
    ) {
      return advance(78, "Building Hub · finalizing image");
    }

    // Small bounded monotonic micro-ticks during long quiet phases (apk/bun install)
    if (
      stageHint &&
      /(?:Installed|Resolving|Fetching|Bundled|✓|\(\d+\/\d+\)\s+Installing)/i.test(
        line,
      )
    ) {
      const cap =
        stageHint === "deps"
          ? 36
          : stageHint === "nodes"
            ? 57
            : stageHint === "bundle"
              ? 69
              : 77;
      microTicksInPhase += 1;
      if (microTicksInPhase % 2 === 1 && percent < cap) {
        return advance(percent + 1, detail);
      }
    }

    return null;
  }

  return {
    feed,
    current: (): ParsedProgressSample => ({
      percent,
      phase: "transfer",
      detail,
    }),
  };
}

/**
 * Backwards-compatible fallback: maps older host-updater coarse status/messages
 * (with no `progressPercent` / `progressPhase` fields) into structured progress.
 */
export function inferLegacyProgress(
  state: HubUpdateState,
  progressMessage: string | null,
  prevPercent = 0,
): ParsedProgressSample {
  if (state === "updated") {
    return {
      percent: 100,
      phase: "verify",
      detail: progressMessage ?? "Update applied.",
    };
  }
  if (state === "restarting") {
    const msg = progressMessage ?? "Restarting BokyBot…";
    const isVerify = /health|waiting for updated|verif|ready/i.test(msg);
    return {
      percent: clampMonotonicPercent(isVerify ? 94 : 88, prevPercent),
      phase: isVerify ? "verify" : "restart",
      detail: msg,
    };
  }

  const msg = progressMessage ?? "Installing update…";
  let candidate = 4;
  let phase: HubUpdatePhase = "check";

  if (/rollback|snapshot|backup/i.test(msg)) {
    candidate = 10;
    phase = "snapshot";
  } else if (/migration|pre-flight|preflight/i.test(msg)) {
    candidate = 82;
    phase = "restart";
  } else if (/building\s*\(4\/4\)|assembling runtime/i.test(msg)) {
    candidate = 72;
    phase = "transfer";
  } else if (/building\s*\(3\/4\)|bundling web/i.test(msg)) {
    candidate = 58;
    phase = "transfer";
  } else if (/building\s*\(2\/4\)|compiling device node/i.test(msg)) {
    candidate = 44;
    phase = "transfer";
  } else if (/building\s*\(1\/4\)|installing dependenc/i.test(msg)) {
    candidate = 28;
    phase = "transfer";
  } else if (/building/i.test(msg)) {
    candidate = 24;
    phase = "transfer";
  } else if (/pull|download|prebuilt|verifying and pulling/i.test(msg)) {
    candidate = 18;
    phase = "transfer";
  } else if (/checking|starting update/i.test(msg)) {
    candidate = 3;
    phase = "check";
  }

  return {
    percent: clampMonotonicPercent(candidate, prevPercent),
    phase,
    detail: msg,
  };
}

export interface ResolveUpdateProgressInput {
  state: HubUpdateState;
  now: number;
  hostPercent?: number | null | undefined;
  hostPhase?: HubUpdatePhase | null | undefined;
  hostDetail?: string | null | undefined;
  progressMessage?: string | null | undefined;
  startedAt?: number | null | undefined;
  updatedAt?: number | null | undefined;
  recentLines?: readonly string[] | null | undefined;
  prevPercent?: number | undefined;
  prevPhase?: HubUpdatePhase | null | undefined;
  stallThresholdMs?: number | undefined;
}

/**
 * Produces the canonical `HubUpdateProgress` payload for `HubUpdateStatus`,
 * enforcing monotonic percentages & phases, safe fallback for legacy host updaters,
 * conservative ETA estimation, and stalled-heartbeat detection.
 */
export function resolveUpdateProgress(
  input: ResolveUpdateProgressInput,
): HubUpdateProgress | null {
  if (
    input.state !== "applying" &&
    input.state !== "restarting" &&
    input.state !== "updated"
  ) {
    return null;
  }

  const prevPercent =
    input.state === "updated"
      ? 100
      : Math.min(99, Math.max(0, Math.round(input.prevPercent ?? 0)));
  const fallback = inferLegacyProgress(
    input.state,
    sanitizeProgressLine(input.progressMessage, 200),
    prevPercent,
  );

  const hasStructuredPercent =
    typeof input.hostPercent === "number" && Number.isFinite(input.hostPercent);
  const rawPercent =
    input.state === "updated"
      ? 100
      : hasStructuredPercent
        ? clampMonotonicPercent(input.hostPercent, prevPercent)
        : fallback.percent;
  const percent = input.state === "updated" ? 100 : Math.min(99, rawPercent);

  const rawPhase: HubUpdatePhase =
    input.state === "updated" ? "verify" : (input.hostPhase ?? fallback.phase);
  const phase: HubUpdatePhase =
    input.state === "updated"
      ? "verify"
      : clampMonotonicPhase(rawPhase, input.prevPhase);

  const detail =
    sanitizeProgressLine(input.hostDetail, 200) ??
    sanitizeProgressLine(input.progressMessage, 200) ??
    fallback.detail;

  const startedAt =
    typeof input.startedAt === "number" &&
    Number.isFinite(input.startedAt) &&
    input.startedAt > 0
      ? Math.floor(input.startedAt)
      : null;

  const updatedAt =
    typeof input.updatedAt === "number" &&
    Number.isFinite(input.updatedAt) &&
    input.updatedAt > 0
      ? Math.floor(input.updatedAt)
      : null;

  const threshold = Math.max(
    1_000,
    input.stallThresholdMs ?? DEFAULT_STALL_THRESHOLD_MS,
  );
  const heartbeatRef = updatedAt ?? startedAt;
  const stalled =
    (input.state === "applying" || input.state === "restarting") &&
    heartbeatRef !== null &&
    input.now - heartbeatRef >= threshold;

  // Deterministic ETA anchored to the last heartbeat (avoids spurious event churn every poll).
  let etaSeconds: number | null = null;
  if (
    !stalled &&
    input.state !== "updated" &&
    percent >= 10 &&
    percent < 98 &&
    startedAt !== null &&
    heartbeatRef !== null &&
    heartbeatRef > startedAt
  ) {
    const elapsedSec = (heartbeatRef - startedAt) / 1000;
    if (elapsedSec >= 4) {
      const est = Math.round(((100 - percent) / percent) * elapsedSec);
      if (Number.isFinite(est) && est >= 1 && est <= 3_600) {
        etaSeconds = est;
      }
    }
  }

  const recentLines = input.recentLines
    ?.map((l) => sanitizeProgressLine(l, 200))
    .filter((l): l is string => l !== null)
    .slice(-MAX_RECENT_PROGRESS_LINES);

  return {
    percent,
    phase,
    detail,
    startedAt,
    updatedAt,
    ...(etaSeconds !== null ? { etaSeconds } : {}),
    ...(stalled ? { stalled: true } : {}),
    ...(recentLines && recentLines.length > 0 ? { recentLines } : {}),
  };
}
