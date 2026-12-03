/**
 * Abuse cases for H-72, a project's workspace in the sandbox. TASKS.md rule 6.
 *
 * A card's run folder is untrusted: tainted, auto-approved exec writes its hooks, config,
 * attributes and refs. The workspace is built by the Hub, so the attacks are the ones a
 * model- or card-controlled value could use to reach further:
 *
 * - a model-proposed name like `../x` or `~` reaching a path;
 * - a call mounting more than it should: `~` (and with it the node's key, SEC-32), the
 *   project folder or `main.git` for anything that runs git in a card's repository, or
 *   another run's folder;
 * - a call off the pinned shape: network on, another image, a pull after `create`;
 * - a reviewed card's ref moved to a commit added after review;
 * - shell syntax in an argument becoming a second command.
 *
 * These drive the whole lifecycle through a recording exec and assert the dispatched calls.
 * That planted hooks, `core.fsmonitor` and drivers never run is shown against real git by
 * `project-workspace-git.test.ts`; that the network is off, against a real daemon by
 * `packages/hub/src/projects/workspace.smoke.ts`.
 */
import { describe, expect, test } from "bun:test";
import {
  type ClientConnection,
  cardSandboxCall,
  createEventStream,
  createProjects,
  PROJECT_IMAGE,
  type ProjectRef,
  ProjectWorkspace,
  projectDeviceSource,
  projectRelDir,
  runCwd,
  type SandboxCall,
  type SandboxResult,
  shellQuote,
  silentLogger,
  type WorkspaceOp,
} from "@bokybot/hub";
import { memoryStorage, seedTenant } from "@bokybot/hub/testing";
import {
  type DeviceId,
  ErrorCode,
  newId,
  type Project,
  type RpcError,
  type UserId,
} from "@bokybot/protocol";
import { fixtures } from "@bokybot/protocol/testing";

const project = {
  id: "prj_victim1",
  ownerId: "usr_owner1" as UserId,
  deviceId: "dev_node0001" as DeviceId,
};
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

/** Runs every operation once; returns what was dispatched. */
async function lifecycle(answer: (op: WorkspaceOp) => SandboxResult) {
  const sent: { op: WorkspaceOp; call: SandboxCall }[] = [];
  const ws = new ProjectWorkspace({
    exec: async (call, { op }) => {
      sent.push({ op, call });
      return answer(op);
    },
  });
  const run = {
    project,
    cardId: "crd_1",
    runId: "run_1",
    branch: "card/crd_1",
  };
  await ws.create(project);
  await ws.prepareRun({ ...run, startSha: SHA_A, baseSha: SHA_B });
  await ws.bundleRun(run);
  await ws.importRun({ ...run, expectedSha: SHA_A });
  await ws.merge({
    project,
    cardId: "crd_1",
    recordedSha: SHA_B,
    reviewedSha: SHA_A,
  });
  await ws.readMain(project);
  await ws.exportMain(project, SHA_A);
  return sent;
}
const tagged = (): SandboxResult => ({
  ok: true,
  output: `SHA ${SHA_A}\n`,
  exitCode: 0,
});

describe("H-72 abuse cases: what a card or a model can't make the Hub do", () => {
  test("a model-proposed name never becomes a path", () => {
    for (const name of [
      "../x",
      "..",
      "~",
      "/etc",
      "a/../../b",
      "a b",
      "a\nb",
      ".x",
    ]) {
      expect(() => projectRelDir(name)).toThrow();
      expect(() => runCwd("prj_ok", name, "run_1")).toThrow();
      expect(() => runCwd("prj_ok", "crd_1", name)).toThrow();
    }
  });

  test("no call ever mounts ~ (the node's key lives under it, SEC-32)", async () => {
    const sent = await lifecycle(tagged);
    for (const { call } of sent) {
      expect(call.cwd.startsWith("~/bokybot-projects")).toBe(true);
      expect(call.cwd).not.toBe("~");
    }
  });

  test("git that runs inside a card's repository mounts that run's folder only", async () => {
    const sent = await lifecycle(tagged);
    const inRepo = sent.filter((s) =>
      (["checkout_run", "bundle_run"] as WorkspaceOp[]).includes(s.op),
    );
    expect(inRepo).toHaveLength(2);
    for (const { call } of inRepo) {
      expect(call.cwd).toBe(runCwd(project.id, "crd_1", "run_1"));
      expect(call.command).not.toContain("main.git");
      expect(call.command).not.toContain("..");
    }
  });

  test("calls that mount the project folder never run git in a card's repository", async () => {
    const sent = await lifecycle(tagged);
    for (const { op, call } of sent) {
      if (op === "checkout_run" || op === "bundle_run" || op === "create")
        continue;
      expect(call.cwd).toBe(`~/${projectRelDir(project.id)}`);
      // The only git that may touch a run folder is the fetch into the repository the Hub
      // just made (prepare_run); everything else reads main.git or /tmp.
      for (const line of call.command.split("\n")) {
        if (!/ git /.test(line)) continue;
        if (op === "prepare_run") continue;
        expect(line).not.toMatch(/'-C' 'cards\//);
      }
    }
  });

  test("a symlinked or missing bundle is refused rather than followed", async () => {
    const sent = await lifecycle(tagged);
    const imp = sent.find((s) => s.op === "import_run")?.call.command ?? "";
    expect(imp).toContain('[ -L "$src" ]');
    // The node reports the guard's exit as a plain non-zero exit.
    const ws = new ProjectWorkspace({
      exec: async () => ({
        ok: false,
        output: "",
        exitCode: 4,
        error: { code: "exit_nonzero", message: "exited with 4" },
      }),
    });
    const r = await ws.importRun({
      project,
      cardId: "crd_1",
      runId: "run_1",
      branch: "card/crd_1",
    });
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe("no_bundle");
  });

  test("every call keeps the pinned shape, and only create may pull", async () => {
    const sent = await lifecycle(tagged);
    expect(sent.length).toBeGreaterThanOrEqual(9);
    for (const { op, call } of sent) {
      expect(call.network).toBe(false);
      expect(call.strictCwd).toBe(true);
      expect(call.image).toBe(PROJECT_IMAGE);
      expect(call.pull).toBe(op === "create" ? "missing" : "never");
    }
    const card = cardSandboxCall({
      projectId: project.id,
      cardId: "crd_1",
      runId: "run_1",
      command: "id",
    });
    expect(card).toMatchObject({
      network: false,
      pull: "never",
      strictCwd: true,
    });
  });

  test("a commit added after review never becomes the card's ref", async () => {
    const ws = new ProjectWorkspace({
      // The bundle's tip is a newer commit than the reviewed one.
      exec: async () => ({ ok: true, output: `SHA ${SHA_B}\n`, exitCode: 0 }),
    });
    const r = await ws.importRun({
      project,
      cardId: "crd_1",
      runId: "run_1",
      branch: "card/crd_1",
      expectedSha: SHA_A,
    });
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe("reviewed_mismatch");
  });

  test("shell syntax in an argument stays one quoted word", () => {
    expect(shellQuote("x'; rm -rf / #")).toBe("'x'\\''; rm -rf / #'");
    const call = cardSandboxCall({
      projectId: project.id,
      cardId: "crd_1",
      runId: "run_1",
      command: "id",
      image: PROJECT_IMAGE,
    });
    expect(call.cwd).not.toContain("'");
  });
});

describe("H-72 abuse cases: project.create and project.export over the wire", () => {
  /** A Hub whose host node is the owner's first device, every device with a sandbox. */
  function wire() {
    const storage = memoryStorage();
    const sarel = seedTenant(storage, "sarel", "owner");
    const anna = seedTenant(storage, "anna");
    storage.devTeams.set(sarel.user.id, fixtures.devTeam, 0);
    const sent: { ref: ProjectRef; op: WorkspaceOp; call: SandboxCall }[] = [];
    const projects = createProjects({
      storage,
      stream: createEventStream({ storage, logger: silentLogger }),
      isOwner: (u) => u === sarel.user.id,
      logger: silentLogger,
      workspace: {
        devices: projectDeviceSource({
          devices: () => storage.devices.list(sarel.user.id),
          hasSandbox: () => true,
          hostDeviceId: sarel.device.id,
        }),
        exec:
          (ref) =>
          async (call, { op }) => {
            sent.push({ ref, op, call });
            return tagged();
          },
      },
    });
    const methods = projects.handler.client.methods as Record<
      string,
      (c: ClientConnection, p: unknown) => Promise<unknown>
    >;
    const call = (userId: UserId, method: string, params: unknown) =>
      (async () =>
        (methods[method] as (c: ClientConnection, p: unknown) => unknown)(
          { identity: { userId } } as unknown as ClientConnection,
          params,
        ))();
    const code = (p: Promise<unknown>) =>
      p.then(
        () => undefined,
        (e) => (e as RpcError).code,
      );
    return { storage, sarel, anna, projects, sent, call, code };
  }

  test("a device someone else owns, or one they only share with the owner, can't host a project: refused before any call reaches it (INV-12)", async () => {
    const h = wire();
    const shared = h.storage.devices.create(h.anna.user.id, {
      id: newId("device"),
      name: "anna's shared PC",
      kind: "desktop",
      status: "online",
      sharedWith: [h.sarel.user.id],
      createdAt: 0,
    });
    for (const deviceId of [h.anna.device.id, shared.id]) {
      expect(
        await h.code(
          h.call(h.sarel.user.id, "project.create", {
            goal: "Borrow anna's machine",
            workspace: { deviceId },
          }),
        ),
      ).toBe(ErrorCode.InvalidParams);
    }
    expect(h.sent).toEqual([]);
  });

  test("a member can't create or export, and nothing is dispatched for them", async () => {
    const h = wire();
    expect(
      await h.code(h.call(h.anna.user.id, "project.create", { goal: "x" })),
    ).toBe(ErrorCode.Forbidden);
    const { project } = (await h.call(h.sarel.user.id, "project.create", {
      goal: "x",
    })) as { project: Project };
    const before = h.sent.length;
    expect(
      await h.code(
        h.call(h.anna.user.id, "project.export", { projectId: project.id }),
      ),
    ).toBe(ErrorCode.Forbidden);
    expect(h.sent.length).toBe(before);
  });

  test("the pull happens at create only: export dispatches pull never, on the project's own folder, with the recorded SHA", async () => {
    const h = wire();
    const { project } = (await h.call(h.sarel.user.id, "project.create", {
      goal: "x",
    })) as { project: Project };
    await h.call(h.sarel.user.id, "project.export", { projectId: project.id });
    expect(h.sent.map((s) => [s.op, s.call.pull])).toEqual([
      ["create", "missing"],
      ["export", "never"],
    ]);
    const exported = h.sent[1]?.call;
    expect(exported?.cwd).toBe(`~/${projectRelDir(project.id)}`);
    expect(exported?.command).toContain(shellQuote(SHA_A));
  });
});
