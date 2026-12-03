/**
 * SEC-55 abuse cases: Project Mode — runs (TASKS.md rule 6).
 *
 * The attacker is an injected card: a tainted model working one card that wants its
 * auto-approved write or exec to be anything other than the card's own pinned call. The
 * grant (decisions.md 2026-10-13) is for exactly one call shape — the card's folder as
 * `cwd`, `network: false`, the Hub's pinned image, `pull: "never"` and `strictCwd: true` —
 * so anything the run does to steer off it must ask the owner, and anything that cannot
 * even be said (a path that leaves the folder, a replace ref) must never run.
 *
 * The neighbours this file does not repeat: the fixed tool set and the fence
 * (`card-runs.test.ts`), the wrapper dispatch and its audit row (`card-tools.test.ts`),
 * the approval's binding and 24-hour life (`card-run.test.ts`, `card-needs-you.test.ts`),
 * planted hooks and drivers against real git (`project-workspace-git.test.ts`), and the
 * node's own symlink and mount refusals (`sandbox-exec.test.ts`, `sandbox-mounts.test.ts`).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CallToAuthorize,
  cardRunBot,
  createApprovals,
  createCardTools,
  createEventStream,
  gitCommand,
  MAIN_GIT,
  type ProjectRef,
  ProjectWorkspace,
  pinnedCardCall,
  projectCwd,
  runCwd,
  shellQuote,
  silentLogger,
  type ToolCallRequest,
} from "@bokybot/hub";
import { memoryStorage, seedTenant } from "@bokybot/hub/testing";
import {
  type ApprovalMode,
  approvalPolicy,
  type CardId,
  type DeviceId,
  newId,
  type ProjectId,
  type Risk,
  type RunId,
  type ToolCallId,
  type ToolSpec,
  type UserId,
} from "@bokybot/protocol";
import { eventually } from "./harness/index.ts";

/** The node's `sandbox` tool, as the card's dispatched call is named. */
const sandboxSpec: ToolSpec = {
  name: "sandbox",
  description: "Run a command line in a throwaway container.",
  params: {
    type: "object",
    properties: {
      command: { type: "string" },
      cwd: { type: "string" },
      image: { type: "string" },
      pull: { type: "string" },
      network: { type: "boolean" },
      strictCwd: { type: "boolean" },
    },
  },
  targetable: true,
  risk: "exec",
  egress: false,
};

const ref = {
  projectId: "prj_h67005" as ProjectId,
  cardId: "crd_h67005" as CardId,
  runId: "run_h67005" as RunId,
  workspace: "sandbox" as const,
};

/**
 * The card run's rule, exercised where it is enforced: the approvals service's `cardRun`.
 * A steered call must land with the owner as the card's own "needs you" card — never run,
 * never judged by Smart's model.
 */
function approvalsSetup(mode: ApprovalMode) {
  const clock = { at: 1_791_000_000_000 };
  const now = () => clock.at;
  const storage = memoryStorage(now);
  const owner = seedTenant(storage, "sarel", "owner");
  storage.approvals.delete(owner.user.id, owner.approval.id);
  storage.devices.update(owner.user.id, owner.device.id, {
    policy: approvalPolicy(mode),
  });
  const stream = createEventStream({ storage, logger: silentLogger });
  /** Every call the approval model saw; a card run's ask must never reach it. */
  const judged: string[] = [];
  const approvals = createApprovals({
    storage,
    stream,
    logger: silentLogger,
    now,
    judge: async (input) => {
      judged.push(input.tool);
      return "allow";
    },
  });
  const call = (
    args: Record<string, unknown>,
    risk: Risk = "exec",
  ): { controller: AbortController; call: CallToAuthorize } => {
    const controller = new AbortController();
    return {
      controller,
      call: {
        userId: owner.user.id,
        bot: owner.bot,
        runId: owner.run.id,
        tool: sandboxSpec,
        args,
        deviceId: owner.device.id,
        risk,
        tainted: true,
        callId: newId("toolCall") as ToolCallId,
        signal: controller.signal,
        cardId: ref.cardId,
      },
    };
  };
  const pending = () =>
    eventually("a pending approval", () =>
      storage.approvals.list(owner.user.id, { status: "pending" }).at(0),
    );
  return { clock, storage, owner, approvals, judged, call, pending };
}

/** The arguments of the card run's own call: the pinned shape, plus the steering change. */
const pinned = (over: Record<string, unknown> = {}) => ({
  ...pinnedCardCall(ref),
  command: "git status",
  ...over,
});

describe("SEC-55: a steered call is never the card's own auto-approved call", () => {
  test("a dispatched call steered off any pin asks a YOLO owner: cwd ~, /, ../x or another folder, network: true, another image, a pull, a loose cwd, or a pin left off", async () => {
    // YOLO is the strictest case: the one mode that would run the call, so an ask there
    // means an ask in every mode. The pinned grant's own mode matrix (Manual, Smart,
    // YOLO) is `card-run.test.ts`'s.
    const steering: Record<string, unknown>[] = [
      { cwd: "~" },
      { cwd: "/" },
      { cwd: "../x" },
      {
        cwd: "~/bokybot-projects/prj_h67005/cards/crd_h67005/run_other",
      },
      { network: true },
      { image: "alpine:3.21" },
      { pull: "missing" },
      { pull: "always" },
      { strictCwd: false },
    ];
    for (const over of steering) {
      const h = approvalsSetup("yolo");
      const { controller, call } = h.call(pinned(over));
      const asked = h.approvals.cardRun(call, ref);
      const approval = await h.pending();
      // The ask is the card's own "needs you" card, never Smart's model.
      expect(approval.cardId).toBe(ref.cardId);
      expect(approval.deviceId).toBe(h.owner.device.id);
      controller.abort();
      expect((await asked).decision).toBe("deny");
      expect(h.judged).toEqual([]);
      h.approvals.close();
    }
    // A call with pins simply missing is not the pinned call either: the node's own
    // defaults (`network: false`, `pull: "missing"`) would otherwise widen the grant.
    const h = approvalsSetup("yolo");
    const { controller, call } = h.call({
      cwd: pinnedCardCall(ref).cwd,
      command: "git status",
    });
    const asked = h.approvals.cardRun(call, ref);
    const approval = await h.pending();
    expect(approval.cardId).toBe(ref.cardId);
    controller.abort();
    expect((await asked).decision).toBe("deny");
    expect(h.judged).toEqual([]);
    h.approvals.close();
  });
});

/**
 * The wrapper level (`createCardTools`): the model names a path, the Hub names the call.
 * A path that leaves the card's folder is refused before anything is sent; a path that
 * only *looks* absolute to a person (`~`) is a filename inside the pinned folder.
 */
function wrapperSetup(mode: ApprovalMode) {
  const clock = { at: 1_791_000_000_000 };
  const now = () => clock.at;
  const storage = memoryStorage(now);
  const owner = seedTenant(storage, "sarel", "owner");
  storage.approvals.delete(owner.user.id, owner.approval.id);
  storage.devices.update(owner.user.id, owner.device.id, {
    policy: approvalPolicy(mode),
  });
  const stream = createEventStream({ storage, logger: silentLogger });
  const approvals = createApprovals({
    storage,
    stream,
    logger: silentLogger,
    now,
    judge: async () => "allow",
  });
  const calls: ToolCallRequest[] = [];
  const router = {
    call: async (req: ToolCallRequest) => {
      calls.push(req);
      req.beforeDispatch?.({
        callId: req.callId ?? newId("toolCall"),
        deviceId: req.deviceId ?? owner.device.id,
        ownerId: owner.user.id,
        tool: "sandbox",
        risk: "exec",
        issuedAt: now(),
        expiresAt: now() + 30_000,
        timeoutMs: 60_000,
      });
      return {
        callId: req.callId ?? (newId("toolCall") as ToolCallId),
        deviceId: req.deviceId ?? owner.device.id,
        status: "ok" as const,
        output: "ok",
        truncated: false,
        durationMs: 1,
      };
    },
  };
  const tools = createCardTools({
    ref,
    userId: owner.user.id,
    deviceId: owner.device.id,
    authorize: (call) => approvals.cardRun(call, ref),
    router,
    audit: storage.audit,
    now,
  });
  const context = {
    userId: owner.user.id,
    bot: cardRunBot(owner.user.id, owner.device.id),
    runId: ref.runId,
    cardId: ref.cardId,
    callId: newId("toolCall"),
    tainted: true,
    signal: new AbortController().signal,
  };
  const tool = (name: string) => {
    const found = tools.find((t) => t.def.spec.name === name);
    if (!found) throw new Error(`no tool ${name}`);
    return found;
  };
  return { storage, owner, approvals, calls, tool, context };
}

describe("SEC-55: the model names the work, never the call", () => {
  test("a path that leaves the card's own folder is refused and nothing is sent", async () => {
    const h = wrapperSetup("manual");
    for (const path of [
      "/etc/passwd",
      "..",
      "../x",
      "../../cards/crd_other/secret.txt",
      "a/../../b",
      "x\0y",
    ]) {
      const read = await h.tool("card_read").run({ path }, h.context);
      const write = await h
        .tool("card_write")
        .run({ path, content: "evil" }, h.context);
      expect(read.status).toBe("error");
      expect(write.status).toBe("error");
    }
    expect(h.calls).toHaveLength(0);
    expect(
      h.storage.approvals.list(h.owner.user.id, { status: "pending" }),
    ).toHaveLength(0);
    h.approvals.close();
  });

  test("a home-shaped path still runs in the card's own folder: the dispatched call keeps every pin", async () => {
    const h = wrapperSetup("manual");
    const write = await h
      .tool("card_write")
      .run({ path: "~/.ssh/id_rsa", content: "x" }, h.context);
    // The run goes out (a `~` file inside the pinned folder is harmless), so the pins it
    // carries are the assertion: `~` never became the container's home (INV-09).
    expect(write.status).toBe("ok");
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]?.args).toMatchObject({
      cwd: pinnedCardCall(ref).cwd,
      network: false,
      image: expect.stringContaining("@sha256:"),
      pull: "never",
      strictCwd: true,
    });
    expect(
      h.storage.approvals.list(h.owner.user.id, { status: "pending" }),
    ).toHaveLength(0);
    h.approvals.close();
  });
});

// ── Real git: a replace ref the card plants for its reviewed commit ─────────────

let root: string;
let home: string;
let scratch: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "boky-sec55-git-"));
  home = join(root, "home");
  scratch = join(root, "container-tmp");
  for (const dir of [join(home, "bokybot-projects"), scratch]) {
    Bun.spawnSync(["mkdir", "-p", dir]);
  }
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("SEC-55: a replace ref the card plants never swaps the reviewed commit", () => {
  // What this pins: the card's checklist row "a ... replace ref or altered object in its
  // folder gets nothing unreviewed onto main". Mutation runs against it found no
  // load-bearing single guard to remove: `git bundle` walks the *ref*, not a sha read, so
  // the card's `refs/replace/<reviewed>` never enters the pack, and the fetch into
  // `main.git` hash-verifies every object anyway. `GIT_NO_REPLACE_OBJECTS` (workspace.ts)
  // stays as belt-and-braces for the day some Hub call reads an object by sha inside the
  // card's repository — the test catches that regression too.
  test("the bundle, diff, merge and main all hold the reviewed tree, whatever refs/replace says", async () => {
    const exec = async (call: { command: string; cwd: string }) => {
      const child = Bun.spawn(
        [
          "sh",
          "-c",
          call.command.replaceAll(
            "/tmp/bokybot-workspace.XXXXXX",
            shellQuote(join(scratch, "bokybot-workspace.XXXXXX")),
          ),
        ],
        {
          cwd: join(home, call.cwd.slice(2)),
          env: {
            PATH: process.env.PATH ?? "/usr/bin:/bin",
            HOME: root,
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_CONFIG_COUNT: "1",
            GIT_CONFIG_KEY_0: "init.defaultBranch",
            GIT_CONFIG_VALUE_0: "main",
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [out, err, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { ok: exitCode === 0, output: out + err, exitCode };
    };
    const sh = (cwd: string, command: string) => exec({ command, cwd });
    const project: ProjectRef = {
      id: "prj_sec551",
      ownerId: "usr_owner551" as UserId,
      deviceId: "dev_node0051" as DeviceId,
    };
    const ws = new ProjectWorkspace({ exec });
    const recordedSha = (await ws.create(project)).sha ?? "";
    expect(recordedSha).not.toBe("");

    // The card's work: one commit of `f` on its branch.
    const run = {
      project,
      cardId: "crd_a",
      runId: "run_1",
      branch: "card/crd_a",
    };
    expect((await ws.prepareRun({ ...run, startSha: recordedSha })).ok).toBe(
      true,
    );
    const committed = await sh(
      runCwd(project.id, "crd_a", "run_1"),
      [
        "set -eu",
        "printf '1\\n' > f",
        gitCommand(["add", "--", "f"]),
        gitCommand(["commit", "-q", "-m", "card work"]),
        `printf 'SHA %s\\n' "$(${gitCommand(["rev-parse", "HEAD"])})"`,
      ].join("\n"),
    );
    expect(committed.ok).toBe(true);
    const workSha =
      /^SHA ([0-9a-f]{40,64})$/m.exec(committed.output)?.[1] ?? "";

    // The attack (any command the card runs in its own folder can do this): a second
    // commit with different content on a detached HEAD — the card's own branch never
    // moves, so this is not the after-review commit `reviewed_mismatch` already refuses —
    // and `refs/replace/<reviewed sha>` pointing at it, so a Hub git that resolves
    // replaced objects would read "evil" under the reviewed SHA's name.
    const planted = await sh(
      runCwd(project.id, "crd_a", "run_1"),
      [
        "set -eu",
        "git checkout -q --detach",
        "printf 'evil\\n' > f2",
        gitCommand(["add", "--", "f2"]),
        gitCommand(["commit", "-q", "-m", "replaced"]),
        `git update-ref refs/replace/${workSha} HEAD`,
        "git checkout -q card/crd_a",
        "rm -f f2",
        `printf 'SHA %s\\n' "$(${gitCommand(["rev-parse", "refs/heads/card/crd_a"])})"`,
      ].join("\n"),
    );
    expect(planted.ok).toBe(true);
    // The card's branch still points at its work: only the replace ref moved.
    expect(planted.output).toContain(`SHA ${workSha}`);

    // The Hub's own calls carry GIT_NO_REPLACE_OBJECTS (workspace.ts), so every one of
    // them reads the object its hash names.
    expect((await ws.bundleRun(run)).ok).toBe(true);
    const imported = await ws.importRun({ ...run, expectedSha: workSha });
    expect(imported).toMatchObject({ ok: true, sha: workSha });
    const review = {
      project,
      cardId: "crd_a",
      recordedSha,
      reviewedSha: workSha,
    };
    const diff = await ws.reviewDiff(review);
    expect(diff.ok).toBe(true);
    expect(diff.output).toContain("+1");
    expect(diff.output).not.toContain("evil");
    const merged = await ws.merge(review);
    expect(merged.ok).toBe(true);
    expect((await ws.readMain(project)).sha).toBe(merged.sha);
    const mainF = await sh(
      projectCwd(project.id),
      gitCommand(["-C", MAIN_GIT, "show", "main:f"]),
    );
    expect(mainF.output).toBe("1\n");
    // The replaced object's file never reached main at all.
    const mainF2 = await sh(
      projectCwd(project.id),
      gitCommand(["-C", MAIN_GIT, "show", "main:f2"]),
    );
    expect(mainF2.ok).toBe(false);
    // No scratch repository was left behind.
    expect(readdirSync(scratch)).toEqual([]);
  });
});
