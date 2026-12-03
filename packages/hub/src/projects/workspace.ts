/**
 * H-72: a project's workspace.
 *
 * One git repository per project lives on a device inside N-11's Docker sandbox, with
 * `network: false` (INV-09, T4.01, T4.06). The layout under the device's home is fixed:
 *
 *   bokybot-projects/                      must exist (D-14's installer, or the owner)
 *     <project id>/                        the project folder, named from the id only
 *       main.git/                          the bare repository only the Hub's calls touch
 *       cards/<card id>/<run id>/          one fresh folder per card run
 *       export/                            `project.export` bundles of `main`
 *
 * Every call here is one `sandbox` call with the Hub's own argv, `network: false`, the
 * pinned {@link PROJECT_IMAGE} and `strictCwd: true`; only `create` may pull. SEC-32 refuses
 * a `cwd` that is, contains or sits inside the node's own home, so no call mounts `~`.
 *
 * Two kinds of mount, and nothing in between:
 * - **A run folder** (`cards/<card>/<run>`): a card run's own calls (H-67), plus the two Hub
 *   calls that must run git *in* that untrusted repository (checking out the run's branch,
 *   bundling it). Whatever git does there, it can reach only that folder.
 * - **The project folder**: Hub calls that touch `main.git` (create the run's repository and
 *   fetch into it, import a bundle, merge, export). None of them runs git inside a card's
 *   repository: the import copies the bundle *file* out of the run folder into the
 *   container's own `/tmp` and reads only that.
 *
 * Every git invocation carries `-c core.hooksPath=/dev/null`, no system or global config and
 * no system attributes, so no hook, filter, merge or diff driver runs. The merge is
 * `git merge-tree --write-tree` in a bare scratch repository in the container's `/tmp`
 * (never under the mount): no working tree, so no checkout of the card's tree and no in-tree
 * `.gitattributes` is ever read. `main` is written by compare-and-swap from the recorded SHA.
 *
 * {@link SandboxExec} runs a call; `createRouterSandboxExec` (`workspace-exec.ts`) is the
 * production one, with one audit row per call (INV-20).
 */
import { posix } from "node:path";
import type { sandboxTool } from "@bokybot/node";
import type { DeviceId, ErrorInfo, UserId } from "@bokybot/protocol";
import type { z } from "zod";
import type { WorkspaceKind } from "./device-folder.ts";

// ── Layout ──────────────────────────────────────────────────────────────────────

/** Home-relative root of every project workspace on the sandbox device (H-72). */
export const PROJECTS_DIR = "bokybot-projects";
/** Card run folders, inside the project folder. */
export const CARDS_DIR = "cards";
/** Where `project.export` writes its bundles, inside the project folder. */
export const EXPORT_DIR = "export";
/** The bare repository every Hub git call reads and writes. */
export const MAIN_GIT = "main.git";
/** Where a run's bundle is written, at the root of its own folder. */
export const RUN_BUNDLE = ".bokybot-card.bundle";

/**
 * An id accepted in a workspace path. Hub ids are opaque `<prefix>_<body>`, but the path
 * is built from the id and never from a model-proposed name, so this refuses separators,
 * `..`, `~`, NUL and anything that could climb out of {@link PROJECTS_DIR}.
 */
export const WORKSPACE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export class WorkspaceError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "WorkspaceError";
  }
}

function assertId(kind: "project" | "card" | "run", id: string): string {
  if (!WORKSPACE_ID_RE.test(id)) {
    // Name the field and the rule, never the value (AGENTS.md §4).
    throw new WorkspaceError(
      "bad_id",
      `${kind} id: must be a plain identifier, no separators or dots`,
    );
  }
  return id;
}

/** A full object id: 40 hex (SHA-1) or 64 hex (SHA-256). */
export const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * A branch name accepted in a ref. Card branches are Hub-chosen and every use is quoted,
 * so this is defence in depth: no option, separator or ref syntax reaches a git argv.
 */
export const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/;

function assertBranch(branch: string): string {
  if (
    !BRANCH_RE.test(branch) ||
    branch.includes("..") ||
    branch.includes("@{") ||
    branch.includes("//") ||
    branch.includes("/.") ||
    branch.endsWith("/") ||
    branch.endsWith(".") ||
    branch.endsWith(".lock")
  ) {
    throw new WorkspaceError(
      "bad_branch",
      "branch: must be a plain git branch name",
    );
  }
  return branch;
}

/** Refuses anything but a full commit id before it reaches a git argv or a path. */
function assertSha(
  kind: "start" | "base" | "recorded" | "reviewed" | "expected" | "outcome",
  sha: string,
): string {
  if (!SHA_RE.test(sha)) {
    throw new WorkspaceError(
      "bad_sha",
      `${kind} sha: must be a full 40- or 64-hex commit id`,
    );
  }
  return sha;
}

/** The project folder, relative to home: `bokybot-projects/<id>`. */
export function projectRelDir(projectId: string): string {
  return posix.join(PROJECTS_DIR, assertId("project", projectId));
}

/** A run's folder relative to the project folder: `cards/<card id>/<run id>`. */
export function runRel(cardId: string, runId: string): string {
  return posix.join(
    CARDS_DIR,
    assertId("card", cardId),
    assertId("run", runId),
  );
}

/** The `sandbox` `cwd` for `create`: the projects root, never `~` (SEC-32). */
export function projectsCwd(): string {
  return `~/${PROJECTS_DIR}`;
}

/** The `sandbox` `cwd` for a Hub call on `main.git`: the project folder. */
export function projectCwd(projectId: string): string {
  return `~/${projectRelDir(projectId)}`;
}

/** The `sandbox` `cwd` for a card run, and for Hub git *in* its repository: that run only. */
export function runCwd(
  projectId: string,
  cardId: string,
  runId: string,
): string {
  return `~/${posix.join(projectRelDir(projectId), runRel(cardId, runId))}`;
}

// ── The pinned project image ────────────────────────────────────────────────────

/**
 * The one image every project sandbox uses (H-72): Docker's official
 * `buildpack-deps:bookworm-scm` (Debian bookworm with git), pinned by the digest of its
 * multi-platform **image index**, so it runs on amd64 and arm64 devices (a Pi, a Mac). The
 * index (`application/vnd.oci.image.index.v1+json`, read 2026-10-20 with `docker buildx
 * imagetools inspect`) lists linux/amd64, linux/arm64/v8, linux/arm/v7, linux/386 and
 * linux/ppc64le; git is 2.39.5, which has `merge-tree --write-tree` (2.38+). Moving it is
 * a reviewed change of this one constant.
 */
export const PROJECT_IMAGE =
  "docker.io/library/buildpack-deps@sha256:8ea58fbc817960cd62d512044956ff00cb94865e549eeec32c12139413262004";

/** Same grammar as the node's `IMAGE_RE`, but only the digest form. */
const PINNED_IMAGE_RE = /^[a-z0-9]+(?:[._/-][a-z0-9]+)*@sha256:[0-9a-f]{64}$/;

/** True when `image` is a name pinned by a digest (the only accepted form). */
export function isPinnedProjectImage(image: string): boolean {
  return PINNED_IMAGE_RE.test(image);
}

/** Throws unless `image` is a digest-pinned image name. */
export function assertProjectImage(image: string): void {
  if (!isPinnedProjectImage(image)) {
    throw new WorkspaceError(
      "bad_image",
      "project image: must be a name@sha256:<digest>",
    );
  }
}

// ── The sandbox call ────────────────────────────────────────────────────────────

/**
 * One `sandbox` call H-72 dispatches: N-12's own params, narrowed. `network: false` and
 * `strictCwd: true` are literal types, so a call off the pinned shape (which H-67 would
 * not auto-approve) can't be built here.
 */
export interface SandboxCall {
  command: string;
  /** `~/bokybot-projects/...`; the node mounts it at `/work`. */
  cwd: string;
  image: string;
  network: false;
  /** `"missing"` only at `project.create`; `"never"` everywhere else (N-12). */
  pull: "missing" | "never";
  strictCwd: true;
  timeoutMs?: number;
}

// Compile-time tie to the node's schema: if N-12's params drift, this stops compiling.
type SandboxParams = z.input<typeof sandboxTool.params>;
const _sameShape = (call: SandboxCall): SandboxParams => call;
void _sameShape;

/** What a dispatched call returned. `output` is untrusted node output. */
export interface SandboxResult {
  ok: boolean;
  exitCode?: number | undefined;
  output: string;
  error?: ErrorInfo | undefined;
}

/** Which workspace operation a call belongs to; it goes into the audit row. */
export type WorkspaceOp =
  | "create"
  | "prepare_run"
  | "checkout_run"
  | "bundle_run"
  | "import_run"
  | "card_diff"
  | "review_diff"
  | "has_commit"
  | "merge"
  | "write_main"
  | "read_main"
  | "export";

/** Runs one `sandbox` call on the project's device. */
export type SandboxExec = (
  call: SandboxCall,
  meta: { op: WorkspaceOp },
) => Promise<SandboxResult>;

/**
 * The pinned call for one command (H-72). `pull` is the only permitted variation:
 * `"missing"` at `project.create`, `"never"` everywhere else.
 */
export function pinnedCall(options: {
  command: string;
  cwd: string;
  image: string;
  pull: "missing" | "never";
  timeoutMs?: number | undefined;
}): SandboxCall {
  assertProjectImage(options.image);
  return {
    command: options.command,
    cwd: options.cwd,
    image: options.image,
    network: false,
    pull: options.pull,
    strictCwd: true,
    ...(options.timeoutMs === undefined
      ? {}
      : { timeoutMs: options.timeoutMs }),
  };
}

/**
 * The pinned call for one card run's files/exec/git call (H-67 owns the tool set): the only
 * mount is that run's own folder, `network: false`, the pinned image, `pull: "never"`.
 */
export function cardSandboxCall(options: {
  projectId: string;
  cardId: string;
  runId: string;
  command: string;
  image?: string;
  timeoutMs?: number | undefined;
}): SandboxCall {
  return pinnedCall({
    command: options.command,
    cwd: runCwd(options.projectId, options.cardId, options.runId),
    image: options.image ?? PROJECT_IMAGE,
    pull: "never",
    timeoutMs: options.timeoutMs,
  });
}

// ── Hardened git ────────────────────────────────────────────────────────────────

/**
 * The environment every Hub git invocation gets (H-72): no system or global config, no
 * system attributes, no replace objects (a fetched object is the object its hash names),
 * and a fixed identity so a merge or the first commit is deterministic.
 */
export const GIT_SAFE_ENV = [
  "GIT_CONFIG_NOSYSTEM=1",
  "GIT_CONFIG_GLOBAL=/dev/null",
  "GIT_ATTR_NOSYSTEM=1",
  "GIT_NO_REPLACE_OBJECTS=1",
  "GIT_TERMINAL_PROMPT=0",
  "GIT_AUTHOR_NAME=bokybot-hub",
  "GIT_AUTHOR_EMAIL=hub@localhost",
  "GIT_COMMITTER_NAME=bokybot-hub",
  "GIT_COMMITTER_EMAIL=hub@localhost",
].join(" ");

/**
 * The config every Hub git invocation carries. `-c` beats a repository's own config, so a
 * card that writes `core.hooksPath` or `core.fsmonitor` into its `.git/config` changes
 * nothing; it is also passed down to the git processes git itself spawns.
 */
export const GIT_SAFE_CONFIG = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.attributesFile=/dev/null",
  "-c",
  "core.fsmonitor=false",
  // A host's `init.defaultBranch` must not leak into a command's output (and so into a
  // test or a card's report): the initial branch hint is always off.
  "-c",
  "advice.initDefaultBranch=false",
  "-c",
  "init.defaultBranch=main",
];

/** Single-quote a shell token. The only quoting the sandbox command uses. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * A `git` argument that is a shell variable this module set in the same command (a SHA it
 * captured), so it must reach the shell unquoted to expand. Never outside input.
 */
interface ShellArg {
  readonly shell: string;
}

function shellVar(name: string): ShellArg {
  return { shell: `"$${name}"` };
}

/** A hardened `git` invocation: literals quoted, {@link ShellArg}s expanded. */
function gitArgs(tokens: readonly (string | ShellArg)[]): string {
  return [
    GIT_SAFE_ENV,
    "git",
    ...GIT_SAFE_CONFIG,
    ...tokens.map((token) =>
      typeof token === "string" ? shellQuote(token) : token.shell,
    ),
  ].join(" ");
}

/** A hardened `git` invocation, every argument quoted. */
export function gitCommand(args: readonly string[]): string {
  return gitArgs(args);
}

// ── Operations ──────────────────────────────────────────────────────────────────

export interface ProjectRef {
  id: string;
  ownerId: UserId;
  deviceId: DeviceId;
  /**
   * Where the workspace lives (H-72, H-73): the sandbox, or a plain folder on the device.
   * Absent: the sandbox, so a project row written before the field keeps working.
   */
  kind?: WorkspaceKind;
}

export interface WorkspaceOptions {
  exec: SandboxExec;
  /** Default {@link PROJECT_IMAGE}. Overridable only for tests. */
  image?: string;
  /** Bounded per-command timeout. Default 120 s. */
  timeoutMs?: number;
}

/** A step's result, with the SHA the command printed as `SHA <hex>`, if any. */
export interface StepResult {
  ok: boolean;
  exitCode?: number | undefined;
  output: string;
  sha?: string | undefined;
  error?: ErrorInfo | undefined;
}

/**
 * The SHA a step prints as `SHA <hex>`. An explicit tag, never the first hash in the
 * output: `git init`, `mktree` and `commit-tree` print hashes of their own.
 */
export function taggedSha(output: string, tag = "SHA"): string | undefined {
  const re = new RegExp(`^${tag} (${SHA_RE.source.slice(1, -1)})$`, "m");
  return re.exec(output)?.[1];
}

/** `merge` exits with this when the reviewed commit conflicts with `main`. */
export const CONFLICT_EXIT = 3;
/** `import_run` exits with this when the run left no regular bundle file. */
const NO_BUNDLE_EXIT = 4;
/** `review_diff` exits with this when the diff is too large to show a reviewer whole. */
const DIFF_TOO_LARGE_EXIT = 5;

/**
 * The longest diff a reviewer is shown (H-75). The node's sandbox output buffer holds
 * 64 KiB, so a diff bigger than this never reaches a reviewer whole: it is refused, never
 * cut (a reviewer that saw half the diff would pass code it never read).
 */
export const REVIEW_DIFF_MAX = 60_000;

/**
 * A failed step. A refusal from the node itself (no such folder, a protected path, no
 * docker, a timeout) is the reason and passes through; a plain non-zero exit becomes this
 * operation's own code, which is what the caller acts on.
 */
const fail = (
  result: SandboxResult,
  code: string,
  message: string,
): StepResult => ({
  ok: false,
  output: result.output,
  ...(result.exitCode === undefined ? {} : { exitCode: result.exitCode }),
  error:
    result.error && result.error.code !== "exit_nonzero"
      ? result.error
      : { code, message },
});

// Device-folder calls share the host's /tmp, unlike fresh sandbox containers.
const TEMP_WORKSPACE = [
  "workspace_tmp=$(mktemp -d /tmp/bokybot-workspace.XXXXXX)",
  `trap 'rm -rf -- "$workspace_tmp"' EXIT`,
];

export class ProjectWorkspace {
  private readonly exec: SandboxExec;
  private readonly image: string;
  private readonly timeoutMs: number;

  constructor(options: WorkspaceOptions) {
    this.exec = options.exec;
    this.image = options.image ?? PROJECT_IMAGE;
    assertProjectImage(this.image);
    this.timeoutMs = options.timeoutMs ?? 120_000;
  }

  private run(
    op: WorkspaceOp,
    lines: readonly string[],
    cwd: string,
    pull: "missing" | "never" = "never",
  ): Promise<SandboxResult> {
    return this.exec(
      pinnedCall({
        command: ["set -eu", ...lines].join("\n"),
        cwd,
        image: this.image,
        pull,
        timeoutMs: this.timeoutMs,
      }),
      { op },
    );
  }

  /**
   * `project.create`: the only call that may pull (`pull: "missing"`). Checks `git`, makes a
   * fresh project folder (an existing one is refused, never reused), `main.git` with an
   * empty first commit on `main`, and `export/`. Mounts `~/bokybot-projects`, which must
   * exist: a device without it is refused with the reason.
   */
  async create(project: ProjectRef): Promise<StepResult> {
    const dir = assertId("project", project.id);
    const main = posix.join(dir, MAIN_GIT);
    const result = await this.run(
      "create",
      [
        "git --version",
        // No -p: a folder that is already there was not made by this call.
        `mkdir -- ${shellQuote(dir)}`,
        `mkdir -- ${shellQuote(posix.join(dir, EXPORT_DIR))}`,
        gitCommand(["init", "--bare", "-q", "--", main]),
        gitCommand(["-C", main, "symbolic-ref", "HEAD", "refs/heads/main"]),
        // A run's repository and the merge scratch fetch commits by SHA; only Hub calls
        // ever reach main.git (a card run's only mount is its own folder).
        gitCommand([
          "-C",
          main,
          "config",
          "uploadpack.allowAnySHA1InWant",
          "true",
        ]),
        `tree=$(${gitCommand(["-C", main, "mktree"])} </dev/null)`,
        `commit=$(${gitArgs(["-C", main, "commit-tree", shellVar("tree"), "-m", "init"])})`,
        gitArgs([
          "-C",
          main,
          "update-ref",
          "refs/heads/main",
          shellVar("commit"),
        ]),
        `printf 'SHA %s\\n' "$commit"`,
      ],
      projectsCwd(),
      "missing",
    );
    if (!result.ok) {
      if (result.error?.code === "not_found") {
        return fail(
          { ...result, error: undefined },
          "no_projects_dir",
          `project: the device has no ~/${PROJECTS_DIR} folder to hold it`,
        );
      }
      return fail(
        result,
        "create_failed",
        "project: the image pull, git or the workspace setup failed",
      );
    }
    const sha = taggedSha(result.output);
    if (!sha) {
      return fail(result, "no_main", "main: the first commit was not created");
    }
    return { ok: true, output: result.output, sha };
  }

  /**
   * Makes a **fresh** folder for one card run: a new repository with one branch, the
   * card's, at `startSha` (main's recorded SHA, or the card's last bundled head after a
   * reject), plus `baseSha` as tag `base` after a merge conflict. No `main` ref, no other
   * branch, no remote.
   *
   * Two calls: a Hub call on the project folder creates the folder and fetches the commits
   * into the new repository (git runs only in repositories the Hub made); then a call in
   * the run's own sandbox checks the branch out, so writing the card's tree to disk can
   * reach nothing but that folder.
   */
  async prepareRun(options: {
    project: ProjectRef;
    cardId: string;
    runId: string;
    branch: string;
    startSha: string;
    baseSha?: string | undefined;
  }): Promise<StepResult> {
    const { project, cardId, runId, branch, startSha, baseSha } = options;
    const rel = runRel(cardId, runId);
    assertBranch(branch);
    assertSha("start", startSha);
    if (baseSha !== undefined) assertSha("base", baseSha);
    // From `cards/<card>/<run>`, main.git is three levels up.
    const fromRun = posix.join("..", "..", "..", MAIN_GIT);
    const fetch = (sha: string) =>
      gitCommand(["-C", rel, "fetch", "-q", "--no-tags", fromRun, sha]);
    const made = await this.run(
      "prepare_run",
      [
        `mkdir -p -- ${shellQuote(posix.dirname(rel))}`,
        // No -p on the run's own folder: a new path every run, never a reused one.
        `mkdir -- ${shellQuote(rel)}`,
        gitCommand(["init", "-q", "--", rel]),
        fetch(startSha),
        ...(baseSha === undefined ? [] : [fetch(baseSha)]),
        `rm -f -- ${shellQuote(posix.join(rel, ".git", "FETCH_HEAD"))}`,
      ],
      projectCwd(project.id),
    );
    if (!made.ok) {
      return fail(made, "prepare_failed", "run: its folder could not be made");
    }
    const checkedOut = await this.run(
      "checkout_run",
      [
        gitCommand(["checkout", "-q", "-b", branch, "--no-track", startSha]),
        ...(baseSha === undefined
          ? []
          : [gitCommand(["tag", "base", baseSha])]),
        `sha=$(${gitCommand(["rev-parse", "HEAD"])})`,
        `printf 'SHA %s\\n' "$sha"`,
      ],
      runCwd(project.id, cardId, runId),
    );
    if (!checkedOut.ok) {
      return fail(
        checkedOut,
        "prepare_failed",
        "run: its branch could not be checked out",
      );
    }
    return this.step(checkedOut);
  }

  /**
   * A `git bundle` of the run's branch, the only thing the Hub reads out of a run folder.
   * Made in the run's own sandbox, so git running in the untrusted repository can reach
   * nothing else, and written to {@link RUN_BUNDLE} at the folder's root.
   */
  async bundleRun(options: {
    project: ProjectRef;
    cardId: string;
    runId: string;
    branch: string;
  }): Promise<StepResult> {
    const { project, cardId, runId, branch } = options;
    assertBranch(branch);
    const result = await this.run(
      "bundle_run",
      [
        `rm -rf -- ${shellQuote(RUN_BUNDLE)}`,
        gitCommand(["bundle", "create", RUN_BUNDLE, `refs/heads/${branch}`]),
      ],
      runCwd(project.id, cardId, runId),
    );
    return result.ok
      ? this.step(result)
      : fail(result, "bundle_failed", "run: its branch could not be bundled");
  }

  /**
   * Imports a run's bundle into `main.git` as `refs/cards/<card id>`. The bundle *file* is
   * copied out of the run folder into the container's own `/tmp` (refused unless it is a
   * regular file, not a link), then verified and fetched from there: the fetch checks
   * every object's hash and runs nothing from the bundle. No git command runs inside the
   * card's repository.
   *
   * `expectedSha` is the reviewed commit: a bundle whose tip is anything else is refused and
   * `refs/cards/<card id>` is left untouched, so a commit added after review never becomes
   * the ref H-75's diff reads.
   */
  async importRun(options: {
    project: ProjectRef;
    cardId: string;
    runId: string;
    branch: string;
    expectedSha?: string | undefined;
  }): Promise<StepResult> {
    const { project, cardId, runId, branch, expectedSha } = options;
    const src = posix.join(runRel(cardId, runId), RUN_BUNDLE);
    assertBranch(branch);
    if (expectedSha !== undefined) assertSha("expected", expectedSha);
    const copy = shellVar("copy");
    const ref = `refs/cards/${cardId}`;
    const pending = `refs/cards-pending/${cardId}`;
    const lines = [
      ...TEMP_WORKSPACE,
      'copy="$workspace_tmp/card.bundle"',
      `src=${shellQuote(src)}`,
      `if [ ! -f "$src" ] || [ -L "$src" ]; then exit ${NO_BUNDLE_EXIT}; fi`,
      `cat -- "$src" > "$copy"`,
      `${gitArgs(["-C", MAIN_GIT, "bundle", "verify", "-q", copy])} >/dev/null`,
      gitArgs(["-C", MAIN_GIT, "update-ref", "-d", pending]),
      gitArgs([
        "-C",
        MAIN_GIT,
        "fetch",
        "-q",
        "--no-tags",
        copy,
        `refs/heads/${branch}:${pending}`,
      ]),
      `tip=$(${gitArgs(["-C", MAIN_GIT, "rev-parse", "--verify", `${pending}^{commit}`])})`,
      // The ref H-75 reads moves only to the reviewed commit, when there is one.
      expectedSha === undefined
        ? gitArgs(["-C", MAIN_GIT, "update-ref", ref, shellVar("tip")])
        : `if [ "$tip" = ${shellQuote(expectedSha)} ]; then ${gitArgs([
            "-C",
            MAIN_GIT,
            "update-ref",
            ref,
            shellVar("tip"),
          ])}; fi`,
      gitArgs(["-C", MAIN_GIT, "update-ref", "-d", pending]),
      `printf 'SHA %s\\n' "$tip"`,
    ];
    const result = await this.run("import_run", lines, projectCwd(project.id));
    if (!result.ok) {
      return result.exitCode === NO_BUNDLE_EXIT
        ? fail(result, "no_bundle", "run: it left no bundle to import")
        : fail(result, "import_failed", "bundle: it could not be imported");
    }
    const step = this.step(result);
    if (!step.sha) {
      return fail(result, "import_failed", "bundle: it has no tip commit");
    }
    if (expectedSha !== undefined && step.sha !== expectedSha) {
      return {
        ok: false,
        output: step.output,
        sha: step.sha,
        error: {
          code: "reviewed_mismatch",
          message: "bundle: its tip is not the reviewed commit",
        },
      };
    }
    return step;
  }

  /**
   * The card's work as a diff against `recordedSha` (H-75's reviewer reads it): the
   * reviewed commit's SHA and the diff itself. The commit is the tip of
   * `refs/cards/<card id>`, the ref the run's bundle was imported as, so it is the one
   * the run landed — never a value a model wrote. The diff is read in `main.git`, with
   * no external diff driver and no colour, so nothing outside the repository runs.
   */
  async cardDiff(options: {
    project: ProjectRef;
    cardId: string;
    recordedSha: string;
  }): Promise<StepResult> {
    const { project, cardId, recordedSha } = options;
    assertId("card", cardId);
    assertSha("recorded", recordedSha);
    const ref = `refs/cards/${cardId}`;
    const result = await this.run(
      "card_diff",
      [
        `tip=$(${gitCommand([
          "-C",
          MAIN_GIT,
          "rev-parse",
          "--verify",
          `${ref}^{commit}`,
        ])})`,
        `printf 'SHA %s\\n' "$tip"`,
        gitArgs([
          "-C",
          MAIN_GIT,
          "diff",
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
          recordedSha,
          shellVar("tip"),
        ]),
      ],
      projectCwd(project.id),
    );
    if (!result.ok) {
      return fail(result, "diff_failed", "card: its work could not be read");
    }
    const step = this.step(result);
    if (!step.sha) {
      return fail(result, "diff_failed", "card: its work has no commit");
    }
    // The SHA is the first line; the diff is what follows it.
    const breakAt = result.output.indexOf("\n");
    return {
      ok: true,
      output: breakAt >= 0 ? result.output.slice(breakAt + 1) : "",
      sha: step.sha,
    };
  }

  /**
   * The diff a reviewer reads (H-75): the card's work against the commit it started at.
   *
   * Computed in a bare scratch repository in the container's own `/tmp` (never under the
   * mount), fetched from `main.git` with only the recorded and the reviewed SHA: no
   * working tree, so the card's tree is never checked out. `--no-ext-diff` and
   * `--no-textconv` keep the card's own `.gitattributes` from naming a driver that would
   * run. The diff is the card's own text: untrusted (INV-15), and the reviewer reads it
   * fenced.
   *
   * A diff too large to show whole is refused (`diff_too_large`), never cut.
   */
  async reviewDiff(options: {
    project: ProjectRef;
    cardId: string;
    recordedSha: string;
    reviewedSha: string;
  }): Promise<StepResult> {
    const { project, cardId, recordedSha, reviewedSha } = options;
    assertId("card", cardId);
    assertSha("recorded", recordedSha);
    assertSha("reviewed", reviewedSha);
    const scratch = shellVar("scratch");
    const fromMain = shellVar("main");
    const result = await this.run(
      "review_diff",
      [
        ...TEMP_WORKSPACE,
        'scratch="$workspace_tmp/review.git"',
        'main="$PWD/main.git"',
        gitArgs(["init", "--bare", "-q", "--", scratch]),
        gitArgs([
          "-C",
          scratch,
          "fetch",
          "-q",
          "--no-tags",
          fromMain,
          recordedSha,
        ]),
        gitArgs([
          "-C",
          scratch,
          "fetch",
          "-q",
          "--no-tags",
          fromMain,
          reviewedSha,
        ]),
        `${gitArgs([
          "-C",
          scratch,
          "diff",
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
          recordedSha,
          reviewedSha,
        ])} > "$workspace_tmp/review.diff" 2>/dev/null`,
        `size=$(wc -c < "$workspace_tmp/review.diff")`,
        `[ "$size" -le ${REVIEW_DIFF_MAX} ] || exit ${DIFF_TOO_LARGE_EXIT}`,
        'cat -- "$workspace_tmp/review.diff"',
      ],
      projectCwd(project.id),
    );
    if (!result.ok) {
      return result.exitCode === DIFF_TOO_LARGE_EXIT
        ? fail(
            result,
            "diff_too_large",
            "diff: it is too large to review whole",
          )
        : fail(result, "diff_failed", "diff: it could not be read");
    }
    return this.step(result);
  }

  /**
   * H-80: whether a commit is on the card's own ref in `main.git`. The Hub's answer, not
   * the worker's: a run that says `DONE <sha>` has its sha checked against the ref the
   * work landed on, so a sha that was never committed fails the run.
   *
   * `merge-base --is-ancestor` answers the question git can answer: the commit is on the
   * ref (it is the tip, or something the tip descends from). A sha `main.git` has never
   * heard of fails the same way, so both are one `false`.
   */
  async hasCommit(options: {
    project: ProjectRef;
    cardId: string;
    sha: string;
  }): Promise<boolean> {
    const { project, cardId, sha } = options;
    assertId("card", cardId);
    assertSha("outcome", sha);
    const result = await this.run(
      "has_commit",
      [
        gitCommand([
          "-C",
          MAIN_GIT,
          "merge-base",
          "--is-ancestor",
          sha,
          `refs/cards/${cardId}`,
        ]),
      ],
      projectCwd(project.id),
    );
    return result.ok;
  }

  /**
   * Merges the reviewed SHA into `main`. The merge is computed in a bare scratch repository
   * in the container's `/tmp` (never under the mount), fetched from `main.git` with only the
   * recorded and reviewed SHAs, by `git merge-tree --write-tree`: no working tree, so no
   * checkout and no in-tree attributes. The merge commit's objects reach `main.git` under
   * a staging ref; a second call writes `main` by compare-and-swap from the recorded SHA to
   * the SHA computed here (never one read back) and re-reads it. A conflict bounces the
   * card; a `main` that isn't the computed SHA afterwards stops every merge.
   */
  async merge(options: {
    project: ProjectRef;
    cardId: string;
    recordedSha: string;
    reviewedSha: string;
  }): Promise<StepResult> {
    const { project, cardId, recordedSha, reviewedSha } = options;
    assertId("card", cardId);
    assertSha("recorded", recordedSha);
    assertSha("reviewed", reviewedSha);
    const scratch = shellVar("scratch");
    const staging = `refs/merge-staging/${cardId}`;
    const fromMain = shellVar("main");
    const merged = await this.run(
      "merge",
      [
        ...TEMP_WORKSPACE,
        'scratch="$workspace_tmp/merge.git"',
        'main="$PWD/main.git"',
        gitArgs(["init", "--bare", "-q", "--", scratch]),
        gitArgs([
          "-C",
          scratch,
          "fetch",
          "-q",
          "--no-tags",
          fromMain,
          recordedSha,
        ]),
        gitArgs([
          "-C",
          scratch,
          "fetch",
          "-q",
          "--no-tags",
          fromMain,
          reviewedSha,
        ]),
        `if out=$(${gitArgs([
          "-C",
          scratch,
          "merge-tree",
          "--write-tree",
          "--no-messages",
          recordedSha,
          reviewedSha,
        ])}); then :; else rc=$?; if [ "$rc" -eq 1 ]; then exit ${CONFLICT_EXIT}; fi; exit "$rc"; fi`,
        `tree=$(printf '%s\\n' "$out" | head -n 1)`,
        `merged=$(${gitArgs([
          "-C",
          scratch,
          "commit-tree",
          shellVar("tree"),
          "-p",
          recordedSha,
          "-p",
          reviewedSha,
          "-m",
          `Merge card ${cardId}`,
        ])})`,
        // A carrier a failed earlier attempt left would make this push a non-fast-forward.
        gitArgs(["-C", fromMain, "update-ref", "-d", staging]),
        gitArgs([
          "-C",
          scratch,
          "push",
          "-q",
          fromMain,
          { shell: `"$merged:${staging}"` },
        ]),
        `printf 'SHA %s\\n' "$merged"`,
      ],
      projectCwd(project.id),
    );
    if (!merged.ok) {
      return merged.exitCode === CONFLICT_EXIT
        ? fail(
            merged,
            "conflict",
            "merge: the reviewed commit conflicts with main",
          )
        : fail(
            merged,
            "merge_failed",
            "merge: the reviewed commit did not merge",
          );
    }
    const computed = taggedSha(merged.output);
    if (!computed) {
      return fail(
        merged,
        "merge_failed",
        "merge: no merge commit was produced",
      );
    }
    const applied = await this.run(
      "write_main",
      [
        gitCommand([
          "-C",
          MAIN_GIT,
          "update-ref",
          "refs/heads/main",
          computed,
          recordedSha,
        ]),
        gitCommand(["-C", MAIN_GIT, "update-ref", "-d", staging]),
        `readback=$(${gitCommand(["-C", MAIN_GIT, "rev-parse", "refs/heads/main"])})`,
        `printf 'SHA %s\\n' "$readback"`,
      ],
      projectCwd(project.id),
    );
    // The CAS may have failed, or something may have moved `main` since: either way the
    // re-read is not the computed commit, and nothing more merges (a "needs you" card).
    if (!applied.ok || taggedSha(applied.output) !== computed) {
      return {
        ok: false,
        output: applied.output,
        error: {
          code: "main_changed",
          message:
            "main: it is not the computed merge commit, so nothing more merges",
        },
      };
    }
    return { ok: true, output: applied.output, sha: computed };
  }

  /** Reads `main`. Run at close, so a `main` that moved behind the Hub's back is caught. */
  async readMain(project: ProjectRef): Promise<StepResult> {
    const result = await this.run(
      "read_main",
      [
        `sha=$(${gitCommand(["-C", MAIN_GIT, "rev-parse", "refs/heads/main"])})`,
        `printf 'SHA %s\\n' "$sha"`,
      ],
      projectCwd(project.id),
    );
    return result.ok
      ? this.step(result)
      : fail(result, "read_failed", "main: it could not be read");
  }

  /**
   * `project.export`: a `git bundle` of `main` at the recorded SHA and nothing else (plus
   * `HEAD`, so `git clone` checks `main` out), to `export/main-<sha>.bundle`. Refused when
   * `main` is not the recorded SHA.
   */
  async exportMain(
    project: ProjectRef,
    recordedSha: string,
  ): Promise<StepResult> {
    assertSha("recorded", recordedSha);
    // `git -C main.git` resolves the output path against main.git, so `../export`.
    const out = posix.join("..", EXPORT_DIR, `main-${recordedSha}.bundle`);
    const result = await this.run(
      "export",
      [
        `sha=$(${gitCommand(["-C", MAIN_GIT, "rev-parse", "refs/heads/main"])})`,
        `[ "$sha" = ${shellQuote(recordedSha)} ]`,
        gitCommand([
          "-C",
          MAIN_GIT,
          "bundle",
          "create",
          "-q",
          out,
          "refs/heads/main",
          "HEAD",
        ]),
        `printf 'SHA %s\\n' "$sha"`,
      ],
      projectCwd(project.id),
    );
    return result.ok
      ? this.step(result)
      : fail(result, "export_failed", "main: it is not the recorded commit");
  }

  private step(result: SandboxResult): StepResult {
    return {
      ok: result.ok,
      output: result.output,
      ...(result.exitCode === undefined ? {} : { exitCode: result.exitCode }),
      sha: taggedSha(result.output),
      ...(result.error ? { error: result.error } : {}),
    };
  }
}
