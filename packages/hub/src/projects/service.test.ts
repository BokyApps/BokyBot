import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ArtifactRoots,
  type Card,
  type CardColumn,
  type CardId,
  type CardNote,
  type DeviceId,
  ErrorCode,
  type Event,
  newId,
  type Project,
  type RpcError,
  type UserId,
} from "@bokybot/protocol";
import { fixtures, mockLlm } from "@bokybot/protocol/testing";
import type { ClientConnection } from "../connection.ts";
import { openStorage, type Storage } from "../storage/repos.ts";
import { memoryStorage, seedTenant, T0 } from "../storage/testing.ts";
import { createEventStream } from "../stream/index.ts";
import { captureLogs } from "../testing.ts";
import type { HubToolContext } from "../tools/types.ts";
import { projectDeviceSource } from "./device.ts";
import { createProjects, type PlannedCard } from "./index.ts";
import { DEFAULT_LIMITS } from "./scheduler.ts";
import type { ProjectServiceOptions } from "./service.ts";
import {
  PROJECT_IMAGE,
  type ProjectRef,
  projectCwd,
  projectsCwd,
  type SandboxCall,
  type SandboxResult,
  type WorkspaceOp,
} from "./workspace.ts";

const LIMITS = { concurrency: 2, maxTurns: 2000, maxAttempts: 60 };

function setup(
  storage: Storage = memoryStorage(),
  owner: UserId = seedTenant(storage, "sarel", "owner").user.id,
  extra: Partial<
    Pick<ProjectServiceOptions, "resolveModel" | "workspace">
  > = {},
) {
  const events: Event[] = [];
  const stream = createEventStream({
    storage,
    logger: captureLogs().logger,
    onEvents: (_u, es) => events.push(...es),
  });
  const projects = createProjects({
    storage,
    stream,
    isOwner: (u) => u === owner,
    now: () => T0 + 5_000,
    logger: captureLogs().logger,
    ...extra,
  });
  const methods = projects.handler.client.methods as Record<
    string,
    (c: ClientConnection, p: unknown) => unknown
  >;
  const call = (userId: UserId, method: string, params: unknown) =>
    (methods[method] as (c: ClientConnection, p: unknown) => unknown)(
      { identity: { userId } } as unknown as ClientConnection,
      params,
    );
  const project = () =>
    projects.create(owner, {
      goal: "A Todoist clone",
      team: fixtures.devTeam,
      limits: LIMITS,
      workspace: {},
    });
  return { storage, owner, events, projects, call, project };
}

const planned = (
  title: string,
  deps: PlannedCard["id"][] = [],
): PlannedCard => ({
  id: newId("card"),
  title,
  description: `${title}, as the planner wrote it`,
  doneWhen: `tests show ${title}`,
  deps,
  tier: "medium",
  tags: [],
});

const rpcCode = (fn: () => unknown): number | undefined => {
  try {
    fn();
  } catch (e) {
    return (e as RpcError).code;
  }
  return undefined;
};

describe("the board survives a restart (H-60)", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test("a project and its cards, columns and deps are read back after the Hub reopens its database", () => {
    dir = mkdtempSync(join(tmpdir(), "hub-projects-"));
    const first = setup(openStorage({ dir }));
    const p = first.project();
    const a = planned("schema");
    const b = planned("api", [a.id]);
    first.projects.savePlan(first.owner, p.id, [a, b]);
    first.projects.move(first.owner, a.id, "in_progress");
    const before = first.call(first.owner, "project.get", { projectId: p.id });
    first.storage.close();

    const again = setup(openStorage({ dir }), first.owner);
    const after = again.call(again.owner, "project.get", { projectId: p.id });
    expect(after).toEqual(before);
    const { cards } = after as { cards: Card[] };
    expect(cards.map((c) => [c.title, c.column, c.deps])).toEqual([
      ["schema", "in_progress", []],
      ["api", "blocked", [a.id]],
    ]);
    expect(again.call(again.owner, "project.list", {})).toEqual({
      projects: [p],
    });
    again.storage.close();
  });
});

describe("a per-project team override (P-12)", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test("project.setTeam changes one project's team only, leaves the owner's own team alone, emits project.updated and survives a restart", () => {
    dir = mkdtempSync(join(tmpdir(), "hub-projects-"));
    const first = setup(openStorage({ dir }));
    const [provider] = first.storage.providers.list(first.owner);
    if (!provider) throw new Error("seedTenant gives the owner a provider");
    first.storage.providers.update(first.owner, provider.id, {
      models: ["tf-a", "tf-b", "tf-c"],
    });
    const ref = (model: string) => ({ providerId: provider.id, model });
    const own = {
      tiers: { high: ref("tf-a"), medium: ref("tf-b"), low: ref("tf-b") },
      orchestrator: ref("tf-c"),
    };
    first.storage.devTeams.set(first.owner, own, T0);
    const target = first.project();
    const other = first.project();
    const override = {
      tiers: {
        high: ref("tf-b"),
        medium: ref("tf-a"),
        low: ref("tf-a"),
        trivial: ref("tf-c"),
      },
      orchestrator: ref("tf-a"),
    };
    const seen = first.events.length;

    const { project } = first.call(first.owner, "project.setTeam", {
      projectId: target.id,
      team: override,
    }) as { project: Project };
    expect(project).toEqual({ ...target, team: override });
    expect(first.events.slice(seen)).toMatchObject([
      { type: "project.updated", data: { project } },
    ]);
    first.storage.close();

    const again = setup(openStorage({ dir }), first.owner);
    const read = (id: Project["id"]) =>
      (
        again.call(again.owner, "project.get", { projectId: id }) as {
          project: Project;
        }
      ).project;
    expect(read(target.id)).toEqual(project);
    expect(read(other.id)).toEqual(other);
    expect(again.storage.devTeams.get(again.owner)).toEqual(own);
    again.storage.close();
  });
});

describe("cards move only along legal transitions (H-60)", () => {
  test("ready → in progress → for review → back to in progress → for review → complete is allowed", () => {
    const h = setup();
    const p = h.project();
    const [card] = h.projects.savePlan(h.owner, p.id, [planned("a")]);
    const id = (card as Card).id;
    expect(card?.column).toBe("ready");
    for (const to of [
      "in_progress",
      "for_review",
      "in_progress",
      "for_review",
      "complete",
    ] as const) {
      expect(h.projects.move(h.owner, id, to).column).toBe(to);
    }
  });

  test("an illegal move is refused with Conflict, and the card and the event log are untouched", () => {
    const h = setup();
    const p = h.project();
    const a = planned("a");
    const b = planned("b", [a.id]);
    h.projects.savePlan(h.owner, p.id, [a, b]);
    const illegal: [PlannedCard["id"], CardColumn][] = [
      [a.id, "complete"], // ready skips the work
      [a.id, "for_review"],
      [b.id, "in_progress"], // blocked can't start
      [b.id, "blocked"], // no move to the same column
    ];
    const seen = h.events.length;
    for (const [id, to] of illegal) {
      expect(rpcCode(() => h.projects.move(h.owner, id, to))).toBe(
        ErrorCode.Conflict,
      );
    }
    // Nothing leaves Complete.
    for (const to of ["in_progress", "for_review", "complete"] as const) {
      h.projects.move(h.owner, a.id, to);
    }
    const done = h.events.length;
    for (const to of ["ready", "in_progress", "for_review", "blocked"]) {
      expect(
        rpcCode(() => h.projects.move(h.owner, a.id, to as CardColumn)),
      ).toBe(ErrorCode.Conflict);
    }
    expect(h.events.length).toBe(done);
    expect(seen).toBeLessThan(done);
    expect(h.projects.repo.getCard(h.owner, a.id)?.column).toBe("complete");
  });

  test("Blocked → Ready by hand is refused while a dep is not complete", () => {
    const h = setup();
    const p = h.project();
    const a = planned("a");
    const b = planned("b", [a.id]);
    h.projects.savePlan(h.owner, p.id, [a, b]);
    expect(rpcCode(() => h.projects.move(h.owner, b.id, "ready"))).toBe(
      ErrorCode.Conflict,
    );
    expect(h.projects.repo.getCard(h.owner, b.id)?.column).toBe("blocked");
  });
});

describe("a card unblocks when its last dep completes (H-60)", () => {
  test("Blocked → Ready happens by itself, only once every dep is Complete, with a card.updated event", () => {
    const h = setup();
    const p = h.project();
    const a = planned("a");
    const b = planned("b");
    const c = planned("c", [a.id, b.id]);
    h.projects.savePlan(h.owner, p.id, [a, b, c]);
    const finish = (id: PlannedCard["id"]) => {
      for (const to of ["in_progress", "for_review", "complete"] as const) {
        h.projects.move(h.owner, id, to);
      }
    };
    finish(a.id);
    expect(h.projects.repo.getCard(h.owner, c.id)?.column).toBe("blocked");
    const before = h.events.length;
    finish(b.id);
    expect(h.projects.repo.getCard(h.owner, c.id)?.column).toBe("ready");
    const last = h.events.slice(before).at(-1);
    expect(last?.type).toBe("card.updated");
    expect(
      last?.type === "card.updated" && [
        last.data.card.id,
        last.data.card.column,
      ],
    ).toEqual([c.id, "ready"]);
  });

  test("a card added later whose deps are already Complete starts Ready", () => {
    const h = setup();
    const p = h.project();
    const a = planned("a");
    h.projects.savePlan(h.owner, p.id, [a]);
    for (const to of ["in_progress", "for_review", "complete"] as const) {
      h.projects.move(h.owner, a.id, to);
    }
    const { id: _, ...fields } = planned("b", [a.id]);
    const { card } = h.call(h.owner, "project.addCard", {
      ...fields,
      projectId: p.id,
    }) as { card: Card };
    expect(card.column).toBe("ready");
    expect(card.attempts).toBe(0);
  });
});

describe("a finished project takes no new cards (H-60)", () => {
  test("addCard works while the project is open, and is refused with Conflict once it is stopped or complete", () => {
    const h = setup();
    for (const status of [
      "planning",
      "awaiting_approval",
      "running",
      "paused",
    ] as const) {
      const p = h.projects.repo.createProject(h.owner, {
        ...fixtures.project,
        id: newId("project"),
        status,
        createdAt: T0 + 5_000,
      });
      const { card } = h.call(h.owner, "project.addCard", {
        projectId: p.id,
        title: "in time",
        description: "x",
        doneWhen: "x",
        deps: [],
        tier: "medium",
        tags: [],
      }) as { card: Card };
      expect(card.column).toBe("ready");
    }
    for (const status of ["stopped", "complete"] as const) {
      const p = h.projects.repo.createProject(h.owner, {
        ...fixtures.project,
        id: newId("project"),
        status,
        createdAt: T0 + 5_000,
      });
      const seen = h.events.length;
      expect(
        rpcCode(() =>
          h.call(h.owner, "project.addCard", {
            projectId: p.id,
            title: "too late",
            description: "x",
            doneWhen: "x",
            deps: [],
            tier: "medium",
            tags: [],
          }),
        ),
      ).toBe(ErrorCode.Conflict);
      expect(h.projects.repo.listCards(h.owner, p.id)).toEqual([]);
      expect(h.events.length).toBe(seen);
    }
  });
});

const rpcCodeAsync = async (p: unknown): Promise<number | undefined> => {
  try {
    await p;
  } catch (e) {
    return (e as RpcError).code;
  }
  return undefined;
};

const MAIN = "c".repeat(40);

/**
 * H-72: a Hub with a workspace. `host` is `BOKY_PROJECT_HOST_DEVICE` (the operator names it
 * once D-14 is set up), `sandboxes` the devices whose live node offers `sandbox`.
 */
function sandboxSetup(
  options: {
    host?: "owned" | "unset";
    sandboxes?: "host" | "none";
    team?: boolean;
    reply?: (op: WorkspaceOp) => SandboxResult;
  } = {},
) {
  const storage = memoryStorage();
  const owner = seedTenant(storage, "sarel", "owner").user.id;
  if (options.team !== false) storage.devTeams.set(owner, fixtures.devTeam, T0);
  const hostDevice = storage.devices.list(owner)[0]?.id as DeviceId;
  const sandboxes = new Set<DeviceId>(
    options.sandboxes === "none" ? [] : [hostDevice],
  );
  const sent: { ref: ProjectRef; op: WorkspaceOp; call: SandboxCall }[] = [];
  const reply =
    options.reply ??
    ((): SandboxResult => ({ ok: true, output: `SHA ${MAIN}\n` }));
  const h = setup(storage, owner, {
    workspace: {
      devices: projectDeviceSource({
        devices: () => storage.devices.list(owner),
        hasSandbox: (id) => sandboxes.has(id),
        hostDeviceId: options.host === "unset" ? undefined : hostDevice,
      }),
      exec:
        (ref) =>
        async (call, { op }) => {
          sent.push({ ref, op, call });
          return reply(op);
        },
    },
  });
  const create = (params: unknown) =>
    h.call(h.owner, "project.create", params) as Promise<{ project: Project }>;
  return { ...h, hostDevice, sandboxes, sent, create };
}

describe("a project's workspace in the sandbox (H-72)", () => {
  test("a project with no device picked lands on the Hub host's node: one Hub call pulls the pinned image, checks git and makes main, with no approval asked, and main's commit is recorded", async () => {
    const h = sandboxSetup();
    const { project } = await h.create({ goal: "A Todoist clone" });
    expect(project.workspace.deviceId).toBe(h.hostDevice);
    expect(project.status).toBe("planning");
    expect(project.team).toEqual(fixtures.devTeam);
    expect(project.limits).toEqual(DEFAULT_LIMITS);
    expect(h.projects.repo.getMainSha(h.owner, project.id)).toBe(MAIN);
    expect(h.sent).toHaveLength(1);
    const [first] = h.sent;
    expect(first?.op).toBe("create");
    expect(first?.ref).toEqual({
      id: project.id,
      ownerId: h.owner,
      deviceId: h.hostDevice,
      kind: "sandbox",
    });
    expect(first?.call).toMatchObject({
      cwd: projectsCwd(),
      image: PROJECT_IMAGE,
      network: false,
      pull: "missing",
      strictCwd: true,
    });
    expect(first?.call.command).toContain("git --version");
    expect(first?.call.command).toContain(`mkdir -- '${project.id}'`);
    // The Hub's own call: nothing waited on the owner, in any approval mode.
    expect(h.events.some((e) => e.type.startsWith("approval."))).toBe(false);
  });

  test("with no device picked, a Hub host that has no D-14 sandbox refuses the project with the reason, and nothing is dispatched or saved", async () => {
    for (const hub of [
      sandboxSetup({ host: "unset" }),
      sandboxSetup({ sandboxes: "none" }),
    ]) {
      let message = "";
      try {
        await hub.create({ goal: "A Todoist clone" });
      } catch (e) {
        expect((e as RpcError).code).toBe(ErrorCode.InvalidParams);
        message = (e as RpcError).message;
      }
      expect(message).toContain("pick a device");
      expect(hub.sent).toEqual([]);
      expect(hub.projects.repo.listProjects(hub.owner)).toEqual([]);
    }
  });

  test("a picked device someone else owns, and one only shared with the owner, are both refused before any call", async () => {
    const h = sandboxSetup();
    const member = seedTenant(h.storage, "member", "member");
    const shared = h.storage.devices.create(member.user.id, {
      id: newId("device"),
      name: "member's shared PC",
      kind: "desktop",
      status: "online",
      sharedWith: [h.owner],
      createdAt: T0,
    });
    for (const deviceId of [member.device.id, shared.id]) {
      h.sandboxes.add(deviceId);
      expect(
        await rpcCodeAsync(
          h.create({ goal: "A Todoist clone", workspace: { deviceId } }),
        ),
      ).toBe(ErrorCode.InvalidParams);
    }
    expect(h.sent).toEqual([]);
    expect(h.projects.repo.listProjects(h.owner)).toEqual([]);
  });

  test("a picked device the owner owns, with a sandbox, hosts the project even when the Hub host has none", async () => {
    const h = sandboxSetup({ host: "unset" });
    const own = h.storage.devices.create(h.owner, {
      id: newId("device"),
      name: "Pi",
      kind: "server",
      status: "online",
      createdAt: T0,
    });
    // Without its sandbox it is refused; with it, the project lands there.
    expect(
      await rpcCodeAsync(
        h.create({ goal: "A parser", workspace: { deviceId: own.id } }),
      ),
    ).toBe(ErrorCode.InvalidParams);
    h.sandboxes.add(own.id);
    const { project } = await h.create({
      goal: "A parser",
      workspace: { deviceId: own.id },
    });
    expect(project.workspace.deviceId).toBe(own.id);
    expect(h.sent.map((s) => s.ref.deviceId)).toEqual([own.id]);
  });

  test("project.create is refused with the reason when the image pull or git --version fails, and no project is saved", async () => {
    const h = sandboxSetup({
      reply: () => ({
        ok: false,
        output: "",
        exitCode: 127,
        error: { code: "exit_nonzero", message: "sandbox: exit 127" },
      }),
    });
    let refused: RpcError | undefined;
    try {
      await h.create({ goal: "A Todoist clone" });
    } catch (e) {
      refused = e as RpcError;
    }
    expect(refused?.code).toBe(ErrorCode.InvalidParams);
    expect(refused?.message).toBe(
      "project: the image pull, git or the workspace setup failed",
    );
    expect(h.projects.repo.listProjects(h.owner)).toEqual([]);
  });

  test("a goal like ../x or ~ never reaches the folder: the path is made from the project's id", async () => {
    const h = sandboxSetup();
    for (const goal of ["../x", "~", "$(touch /tmp/pwned)"]) {
      const { project } = await h.create({ goal });
      const call = h.sent.at(-1)?.call;
      expect(call?.cwd).toBe(projectsCwd());
      expect(call?.command).toContain(`mkdir -- '${project.id}'`);
      expect(call?.command).not.toContain(goal);
    }
  });

  test("without a dev team the project is refused with the reason, before any call", async () => {
    const h = sandboxSetup({ team: false });
    expect(await rpcCodeAsync(h.create({ goal: "A Todoist clone" }))).toBe(
      ErrorCode.InvalidParams,
    );
    expect(h.sent).toEqual([]);
  });

  test("project.export writes a bundle of main at the recorded SHA into export/ and answers its path, and no call after create pulls", async () => {
    const h = sandboxSetup();
    const { project } = await h.create({ goal: "A Todoist clone" });
    const out = await h.call(h.owner, "project.export", {
      projectId: project.id,
    });
    expect(out).toEqual({ path: `export/main-${MAIN}.bundle`, sha: MAIN });
    const exported = h.sent.at(-1);
    expect(exported?.op).toBe("export");
    expect(exported?.call).toMatchObject({
      cwd: projectCwd(project.id),
      image: PROJECT_IMAGE,
      network: false,
      pull: "never",
      strictCwd: true,
    });
    expect(exported?.call.command).toContain(`[ "$sha" = '${MAIN}' ]`);
    expect(exported?.call.command).toContain("refs/heads/main");
    expect(
      h.sent.filter((s) => s.call.pull !== "never").map((s) => s.op),
    ).toEqual(["create"]);
  });

  test("project.export is refused when main is not the recorded commit", async () => {
    const h = sandboxSetup({
      reply: (op) =>
        op === "create"
          ? { ok: true, output: `SHA ${MAIN}\n` }
          : { ok: false, output: "", exitCode: 1 },
    });
    const { project } = await h.create({ goal: "A Todoist clone" });
    expect(
      await rpcCodeAsync(
        h.call(h.owner, "project.export", { projectId: project.id }),
      ),
    ).toBe(ErrorCode.Conflict);
  });
});

describe("a project's workspace in a device folder (H-73)", () => {
  test("a device the owner can't use is refused, and so is one that is offline", () => {
    const h = setup();
    const member = seedTenant(h.storage, "member", "member");
    const folder = (deviceId: DeviceId) => ({
      goal: "A parser that keeps its last line",
      team: fixtures.devTeam,
      limits: LIMITS,
      workspace: { kind: "device-folder" as const, deviceId },
    });
    // Someone else's device: the owner may not put a project folder on it.
    expect(
      rpcCode(() => h.projects.create(h.owner, folder(member.device.id))),
    ).toBe(ErrorCode.InvalidParams);
    // The owner's own device, but offline: it cannot hold the folder.
    const own = h.storage.devices.list(h.owner)[0];
    expect(own).toBeDefined();
    expect(
      rpcCode(() => h.projects.create(h.owner, folder(own?.id as DeviceId))),
    ).toBe(ErrorCode.InvalidParams);
    // Online: the project is made, and it says where its workspace lives.
    h.storage.devices.update(h.owner, own?.id as DeviceId, {
      status: "online",
    });
    const project = h.projects.create(h.owner, folder(own?.id as DeviceId));
    expect(project.workspace).toEqual({
      kind: "device-folder",
      deviceId: own?.id,
    });
  });

  test("a folder without a device is refused", () => {
    const h = setup();
    expect(
      rpcCode(() =>
        h.projects.create(h.owner, {
          goal: "A parser",
          team: fixtures.devTeam,
          limits: LIMITS,
          workspace: { kind: "device-folder" },
        }),
      ),
    ).toBe(ErrorCode.InvalidParams);
  });

  test("a device folder keeps the roots the janitor cleans (H-73 with H-89)", () => {
    const h = setup();
    const own = h.storage.devices.list(h.owner)[0];
    h.storage.devices.update(h.owner, own?.id as DeviceId, {
      status: "online",
    });
    const project = h.projects.create(h.owner, {
      goal: "A parser that keeps its last line",
      team: fixtures.devTeam,
      limits: LIMITS,
      workspace: {
        kind: "device-folder",
        deviceId: own?.id as DeviceId,
        roots: { worktrees: ["/srv/worktrees"], caches: [], builds: [] },
      },
    });
    // Both halves of the workspace survive: where the folders live, and which roots the
    // janitor cleans.
    expect(project.workspace.kind).toBe("device-folder");
    expect(project.workspace.roots).toEqual({
      worktrees: ["/srv/worktrees"],
      caches: [],
      builds: [],
    });
    expect(h.projects.repo.getProject(h.owner, project.id)?.workspace).toEqual(
      project.workspace,
    );
  });
});

describe("a dependency cycle is refused when the plan is saved (H-60)", () => {
  test("a two-card loop, a longer loop and a self-dependency are each refused and nothing is saved", () => {
    const h = setup();
    const p = h.project();
    const a = planned("a");
    const b = planned("b", [a.id]);
    a.deps.push(b.id);
    const x = planned("x");
    const y = planned("y", [x.id]);
    const z = planned("z", [y.id]);
    x.deps.push(z.id);
    const self = planned("self");
    self.deps.push(self.id);
    const seen = h.events.length;
    for (const plan of [[a, b], [planned("ok"), x, y, z], [self]]) {
      expect(() => h.projects.savePlan(h.owner, p.id, plan)).toThrow(
        "deps: a dependency cycle",
      );
    }
    expect(h.projects.repo.listCards(h.owner, p.id)).toEqual([]);
    expect(h.events.length).toBe(seen);
  });

  test("a dep that is no card of this project, a duplicate id or an oversized board is refused", () => {
    const h = setup();
    const p = h.project();
    const other = h.project();
    const theirs = planned("theirs");
    h.projects.savePlan(h.owner, other.id, [theirs]);
    expect(() =>
      h.projects.savePlan(h.owner, p.id, [planned("a", [theirs.id])]),
    ).toThrow("deps: not a card of this project");
    const dup = planned("dup");
    expect(() => h.projects.savePlan(h.owner, p.id, [dup, dup])).toThrow(
      "cards: duplicate card id",
    );
    const many = Array.from({ length: 201 }, (_, i) => planned(`c${i}`));
    expect(rpcCode(() => h.projects.savePlan(h.owner, p.id, many))).toBe(
      ErrorCode.InvalidParams,
    );
    expect(h.projects.repo.listCards(h.owner, p.id)).toEqual([]);
  });

  test("model text with a control or bidi character is refused before anything is written", () => {
    const h = setup();
    const p = h.project();
    const bad = { ...planned("a"), title: "fine‮evil" };
    expect(rpcCode(() => h.projects.savePlan(h.owner, p.id, [bad]))).toBe(
      ErrorCode.InvalidParams,
    );
    expect(h.projects.repo.listCards(h.owner, p.id)).toEqual([]);
  });
});

describe("the artifact roots a project declares (H-89)", () => {
  test("project.setArtifactRoots saves the roots, emits project.updated and keeps the device", () => {
    const h = setup();
    const p = h.project();
    const seen = h.events.length;

    const { roots } = h.call(h.owner, "project.setArtifactRoots", {
      projectId: p.id,
      roots: {
        worktrees: ["/srv/worktrees"],
        caches: ["/srv/cache"],
        builds: [],
      },
    }) as { roots: ArtifactRoots };

    expect(roots).toEqual({
      worktrees: ["/srv/worktrees"],
      caches: ["/srv/cache"],
      builds: [],
    });
    const after = h.projects.repo.getProject(h.owner, p.id);
    expect(after?.workspace.roots).toEqual(roots);
    expect(h.events.slice(seen)).toMatchObject([
      { type: "project.updated", data: { project: after } },
    ]);
  });

  test("a root the janitor may not clean is refused, and nothing is saved", () => {
    const h = setup();
    const p = h.project();

    expect(
      rpcCode(() =>
        h.call(h.owner, "project.setArtifactRoots", {
          projectId: p.id,
          roots: { worktrees: ["/srv/../etc"], caches: [], builds: [] },
        }),
      ),
    ).toBe(ErrorCode.InvalidParams);
    expect(
      rpcCode(() =>
        h.call(h.owner, "project.setArtifactRoots", {
          projectId: p.id,
          roots: { worktrees: ["relative/path"], caches: [], builds: [] },
        }),
      ),
    ).toBe(ErrorCode.InvalidParams);
    expect(h.projects.repo.getProject(h.owner, p.id)?.workspace.roots).toBe(
      undefined,
    );
  });

  test("a member may not declare roots", () => {
    const h = setup();
    const p = h.project();
    const other = seedTenant(h.storage, "anna").user.id;

    expect(
      rpcCode(() =>
        h.call(other, "project.setArtifactRoots", {
          projectId: p.id,
          roots: { worktrees: ["/srv/worktrees"], caches: [], builds: [] },
        }),
      ),
    ).toBe(ErrorCode.Forbidden);
  });
});

describe("the data layer is scoped to the project's owner (INV-04)", () => {
  test("another user's id finds none of the owner's projects or cards, and can't move one", () => {
    const h = setup();
    const other = seedTenant(h.storage, "anna").user.id;
    const p = h.project();
    const a = planned("a");
    h.projects.savePlan(h.owner, p.id, [a]);
    expect(h.projects.repo.getProject(other, p.id)).toBeNull();
    expect(h.projects.repo.listProjects(other)).toEqual([]);
    expect(h.projects.repo.getCard(other, a.id)).toBeNull();
    expect(h.projects.repo.listCards(other, p.id)).toEqual([]);
    expect(rpcCode(() => h.projects.move(other, a.id, "in_progress"))).toBe(
      ErrorCode.NotFound,
    );
    expect(() => h.projects.savePlan(other, p.id, [planned("b")])).toThrow(
      "not found",
    );
    expect(h.projects.repo.getCard(h.owner, a.id)?.column).toBe("ready");
  });
});

describe("the owner's controls on a live project (U-41, H-76)", () => {
  /** A project the owner has approved: H-74 owns the approval, this seeds its result. */
  const running = (h: ReturnType<typeof setup>) => {
    const p = h.project();
    h.projects.repo.setStatus(h.owner, p.id, "running");
    return p;
  };

  test("pause, resume and stop move the project, and the owner sees the new status", async () => {
    const h = setup();
    const p = running(h);
    const paused = h.call(h.owner, "project.pause", {
      projectId: p.id,
    }) as { project: Project };
    expect(paused.project.status).toBe("paused");
    expect(h.projects.repo.getProject(h.owner, p.id)?.status).toBe("paused");
    expect(
      h.events.filter((e) => e.type === "project.updated").at(-1),
    ).toMatchObject({ data: { project: { status: "paused" } } });

    const resumed = h.call(h.owner, "project.resume", {
      projectId: p.id,
    }) as { project: Project };
    expect(resumed.project.status).toBe("running");
    expect(h.projects.repo.getProject(h.owner, p.id)?.status).toBe("running");

    const stopped = (await h.call(h.owner, "project.stop", {
      projectId: p.id,
    })) as { project: Project };
    expect(stopped.project.status).toBe("stopped");
    expect(h.projects.repo.getProject(h.owner, p.id)?.status).toBe("stopped");
  });

  test("a project that is not running does not pause, and one that is not paused does not resume", async () => {
    const h = setup();
    const p = h.project();
    for (const method of ["project.pause", "project.resume"]) {
      expect(rpcCode(() => h.call(h.owner, method, { projectId: p.id }))).toBe(
        ErrorCode.Conflict,
      );
    }
    // `project.stop` is async, so its refusal arrives as a rejection.
    await expect(
      h.call(h.owner, "project.stop", { projectId: p.id }),
    ).rejects.toMatchObject({ code: ErrorCode.Conflict });
    // Nothing moved.
    expect(h.projects.repo.getProject(h.owner, p.id)?.status).toBe("planning");
  });

  test("a member is refused, before any lookup", () => {
    const h = setup();
    const p = h.project();
    const other = seedTenant(h.storage, "anna").user.id;
    expect(
      rpcCode(() => h.call(other, "project.pause", { projectId: p.id })),
    ).toBe(ErrorCode.Forbidden);
    expect(h.projects.repo.getProject(h.owner, p.id)?.status).toBe("planning");
  });

  test("the owner's token cap is saved on the project and kept after a restart", () => {
    const dir = mkdtempSync(join(tmpdir(), "hub-project-limits-"));
    const first = setup(openStorage({ dir }));
    const p = first.project();
    const saved = first.call(first.owner, "project.setLimits", {
      projectId: p.id,
      limits: { ...LIMITS, tokenCap: 5000 },
    }) as { project: Project };
    expect(saved.project.limits.tokenCap).toBe(5000);
    expect(
      first.projects.repo.getProject(first.owner, p.id)?.limits.tokenCap,
    ).toBe(5000);
    first.storage.close();

    const again = setup(openStorage({ dir }), first.owner);
    expect(
      again.projects.repo.getProject(again.owner, p.id)?.limits.tokenCap,
    ).toBe(5000);
    // No cap at all is the default (H-76): leaving it out removes the cap.
    const cleared = again.call(again.owner, "project.setLimits", {
      projectId: p.id,
      limits: LIMITS,
    }) as { project: Project };
    expect(Object.hasOwn(cleared.project.limits, "tokenCap")).toBe(false);
    again.storage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("a paused project starts no card run, a resumed one does, and a stop cancels the run in flight", async () => {
    const h = setup();
    const p = running(h);
    const [a, b] = h.projects.savePlan(h.owner, p.id, [
      planned("a"),
      planned("b"),
    ]);
    if (!a || !b) throw new Error("missing cards");
    let dispatched = 0;
    let cancelled = false;
    const pending: {
      resolve: (usage: { turns: number; tokens: number }) => void;
    }[] = [];
    const scheduler = h.projects.createScheduler(h.owner, p.id, {
      dispatch: () => {
        dispatched += 1;
        const done = Promise.withResolvers<{ turns: number; tokens: number }>();
        pending.push(done);
        return {
          cancel: () => {
            cancelled = true;
            done.resolve({ turns: 0, tokens: 0 });
          },
          done: done.promise,
        };
      },
    });
    // One card at a time: the second waits for the first.
    h.call(h.owner, "project.setLimits", {
      projectId: p.id,
      limits: { ...LIMITS, concurrency: 1 },
    });
    scheduler.addCard(a);
    scheduler.addCard(b);
    expect(dispatched).toBe(1);

    h.call(h.owner, "project.pause", { projectId: p.id });
    expect(scheduler.status).toBe("paused");
    // The first run finishes, so the slot is free: a paused project still starts nothing.
    pending[0]?.resolve({ turns: 1, tokens: 2 });
    await new Promise((r) => setTimeout(r, 0));
    expect(dispatched).toBe(1);

    h.call(h.owner, "project.resume", { projectId: p.id });
    expect(scheduler.status).toBe("running");
    expect(dispatched).toBe(2);

    await h.call(h.owner, "project.stop", { projectId: p.id });
    expect(cancelled).toBe(true);
    expect(scheduler.status).toBe("stopped");
    expect(h.projects.repo.getProject(h.owner, p.id)?.status).toBe("stopped");
  });

  test("every control the screen sends is answered by the Hub", async () => {
    const h = setup();
    const p = running(h);
    const [card] = h.projects.savePlan(h.owner, p.id, [planned("a")]);
    if (!card) throw new Error("missing card");
    // The methods U-41's screen sends. The Hub may refuse the call (a status the control
    // does not fit, a card that is not waiting), but it must know the method: "not
    // implemented" was the bug that left half the screen dead.
    const calls: [string, unknown][] = [
      ["project.approvePlan", { projectId: p.id }],
      ["project.pause", { projectId: p.id }],
      ["project.resume", { projectId: p.id }],
      ["project.stop", { projectId: p.id }],
      ["project.setLimits", { projectId: p.id, limits: LIMITS }],
      [
        "project.addCard",
        {
          projectId: p.id,
          title: "b",
          description: "b",
          doneWhen: "b",
          deps: [],
          tier: "low",
          tags: [],
        },
      ],
      ["card.setTier", { cardId: card.id, tier: "high" }],
      ["card.answer", { cardId: card.id, answer: "yes" }],
      ["project.export", { projectId: p.id }],
    ];
    const missing: string[] = [];
    for (const [method, params] of calls) {
      let code: number | undefined;
      try {
        await h.call(h.owner, method, params);
      } catch (e) {
        code = (e as RpcError).code;
      }
      if (code === ErrorCode.MethodNotFound) missing.push(method);
    }
    expect(missing).toEqual([]);
  });
});

describe('"needs you" decisions (H-77)', () => {
  const ctx = (h: ReturnType<typeof setup>, cardId?: CardId) => {
    const controller = new AbortController();
    return {
      controller,
      ctx: {
        userId: h.owner,
        bot: fixtures.boss,
        tainted: true,
        signal: controller.signal,
        ...(cardId ? { cardId } : {}),
      } as HubToolContext,
    };
  };
  const working = (h: ReturnType<typeof setup>) => {
    const [card] = h.projects.savePlan(h.owner, h.project().id, [planned("a")]);
    const id = (card as Card).id;
    h.projects.move(h.owner, id, "in_progress");
    return id;
  };
  const question = { question: "Keep the old tasks?" };

  test("a run that ends while it waits puts its card back In Progress, with no question left to answer", async () => {
    const h = setup();
    const id = working(h);
    const { ctx: c, controller } = ctx(h, id);
    const asked = h.projects.needsYouTool.run(question, c);
    expect(h.projects.repo.getCard(h.owner, id)?.column).toBe("blocked");
    controller.abort();
    expect((await asked).error?.code).toBe("cancelled");
    const card = h.projects.repo.getCard(h.owner, id);
    expect([card?.column, card?.needsYou]).toEqual(["in_progress", undefined]);
    expect(
      rpcCode(() =>
        h.call(h.owner, "card.answer", { cardId: id, answer: "yes" }),
      ),
    ).toBe(ErrorCode.Conflict);
  });

  test("only a card run asks, one question at a time, on a card being worked", async () => {
    const h = setup();
    // A chat run has no card.
    expect(
      (await h.projects.needsYouTool.run(question, ctx(h).ctx)).error?.code,
    ).toBe("invalid_args");
    // A card nobody is working, or someone else's.
    const [idle] = h.projects.savePlan(h.owner, h.project().id, [planned("b")]);
    const other = seedTenant(h.storage, "anna").user.id;
    const id = working(h);
    for (const c of [
      ctx(h, (idle as Card).id).ctx,
      { ...ctx(h, id).ctx, userId: other },
    ]) {
      expect((await h.projects.needsYouTool.run(question, c)).error?.code).toBe(
        "conflict",
      );
    }
    // A question with a bidi override is refused before it reaches the card.
    expect(
      (
        await h.projects.needsYouTool.run(
          { question: "keep‮ them?" },
          ctx(h, id).ctx,
        )
      ).error?.code,
    ).toBe("invalid_args");
    const first = ctx(h, id);
    const asked = h.projects.needsYouTool.run(question, first.ctx);
    expect(
      (await h.projects.needsYouTool.run(question, ctx(h, id).ctx)).error?.code,
    ).toBe("conflict");
    h.call(h.owner, "card.answer", { cardId: id, answer: "keep them" });
    expect((await asked).output).toBe("The owner answered: keep them");
  });

  test("completing another card does not free a needs-you card mid-wait", async () => {
    const h = setup();
    const p = h.project();
    const [a] = h.projects.savePlan(h.owner, p.id, [planned("a")]);
    const aId = (a as Card).id;
    h.projects.move(h.owner, aId, "in_progress");
    const { ctx: aCtx, controller: ctrl } = ctx(h, aId);
    const asked = h.projects.needsYouTool.run({ question: "how?" }, aCtx);
    expect(h.projects.repo.getCard(h.owner, aId)?.column).toBe("blocked");

    // A second card, with no dependency on A, completes. Its unblock pass must not free A.
    const [b] = h.projects.savePlan(h.owner, p.id, [planned("b")]);
    const bId = (b as Card).id;
    for (const to of ["in_progress", "for_review", "complete"] as const) {
      h.projects.move(h.owner, bId, to);
    }
    const card = h.projects.repo.getCard(h.owner, aId);
    expect(card?.column).toBe("blocked");
    expect(card?.needsYou).toEqual({ kind: "decision", question: "how?" });
    ctrl.abort();
    await asked;
  });

  test("a needs-you card cannot be moved out of Blocked by hand", async () => {
    const h = setup();
    const p = h.project();
    const [a] = h.projects.savePlan(h.owner, p.id, [planned("a")]);
    const aId = (a as Card).id;
    h.projects.move(h.owner, aId, "in_progress");
    const { ctx: aCtx, controller: ctrl } = ctx(h, aId);
    const asked = h.projects.needsYouTool.run({ question: "how?" }, aCtx);
    expect(h.projects.repo.getCard(h.owner, aId)?.column).toBe("blocked");

    expect(rpcCode(() => h.projects.move(h.owner, aId, "ready"))).toBe(
      ErrorCode.Conflict,
    );
    expect(h.projects.repo.getCard(h.owner, aId)?.column).toBe("blocked");
    ctrl.abort();
    await asked;
  });
});

describe("a question a run's outcome raised (H-80)", () => {
  const working = (h: ReturnType<typeof setup>) => {
    const [card] = h.projects.savePlan(h.owner, h.project().id, [planned("a")]);
    const id = (card as Card).id;
    h.projects.move(h.owner, id, "in_progress");
    return id;
  };

  test("the owner answers it: the answer is kept as the card's note and the card is Ready again", () => {
    const h = setup();
    const id = working(h);
    // The run ended with `BLOCKED`: the card waits for the owner and no run is left to
    // answer it.
    h.projects.needsYouDecision(
      h.owner,
      id,
      "the owner must pick the database",
    );
    expect(h.projects.repo.getCard(h.owner, id)?.column).toBe("blocked");

    const answered = h.call(h.owner, "card.answer", {
      cardId: id,
      answer: "use SQLite",
    }) as { card: Card };
    expect(answered.card.column).toBe("ready");
    expect(answered.card.needsYou).toBeUndefined();
    // The answer is kept: the owner's words, as a note on the card.
    const notes = h.events.filter((e) => e.type === "card.note");
    expect(notes).toHaveLength(1);
    const note = (notes[0] as { data: { note: CardNote } }).data.note;
    expect(note.author).toBe("owner");
    expect(note.text).toBe("use SQLite");
    expect(note.reason).toBe("the owner must pick the database");
    // The question is answered once: a second answer finds no question to answer.
    expect(
      rpcCode(() =>
        h.call(h.owner, "card.answer", { cardId: id, answer: "use SQLite" }),
      ),
    ).toBe(ErrorCode.Conflict);
  });

  test("the owner re-tiers a card whose run failed twice at the top tier, and it runs again", () => {
    const h = setup();
    // The card is at the top tier: there is nowhere to escalate to, so it needs the owner.
    const [card] = h.projects.savePlan(h.owner, h.project().id, [
      { ...planned("a"), tier: "high" },
    ]);
    const id = (card as Card).id;
    h.projects.move(h.owner, id, "in_progress");
    // Two failed runs: the second one is the escalation, and at the top tier it needs
    // the owner.
    for (const reason of ["the model is down", "the model is down"]) {
      h.projects.recordOutcome(h.owner, id, newId("run"), {
        kind: "failed",
        reason,
      });
    }
    expect(
      h.projects.recordRunFailure(h.owner, id, "the model is down"),
    ).toEqual({ escalated: false, needsYou: true });
    expect(h.projects.repo.getCard(h.owner, id)?.column).toBe("blocked");

    const moved = h.call(h.owner, "card.setTier", {
      cardId: id,
      tier: "low",
    }) as { card: Card };
    expect(moved.card.tier).toBe("low");
    expect(moved.card.column).toBe("ready");
    expect(moved.card.needsYou).toBeUndefined();
  });
});

describe("persisted model turns (H-91)", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test("card turns and orchestrator calls survive a Hub restart and keep counting without overwriting each other", async () => {
    dir = mkdtempSync(join(tmpdir(), "hub-project-usage-"));
    const llm = new mockLlm.MockLlm([
      mockLlm.reply({ text: "TIER: low\nWHY: small change" }),
      mockLlm.reply({ text: "not a tier" }),
    ]);
    const storage = openStorage({ dir });
    const owner = seedTenant(storage, "sarel", "owner").user.id;
    const first = setup(storage, owner, {
      resolveModel: () => ({ llm, model: "router" }),
    });
    const p = first.project();
    const other = first.project();
    const [a, b] = first.projects.savePlan(owner, p.id, [
      planned("a"),
      planned("b"),
    ]);
    if (!a || !b) throw new Error("missing cards");
    const routed = await first.projects.routeCard(owner, a.id);
    expect(routed.tier).toBe("low");
    // H-74 owns plan approval; seed its resulting status without bypassing the factory's guard.
    storage.db
      .query("UPDATE projects SET status = 'running' WHERE id = ?")
      .run(p.id);
    const done = Promise.withResolvers<{ turns: number; tokens: number }>();
    const scheduler = first.projects.createScheduler(owner, p.id, {
      dispatch: () => ({ cancel() {}, done: done.promise }),
    });
    scheduler.addCard(routed);
    first.call(owner, "card.setTier", { cardId: a.id, tier: "high" });
    // A fallback answer still spent an orchestrator turn while the worker was in flight.
    await first.projects.routeCard(owner, b.id);
    done.resolve({ turns: 4, tokens: 17 });
    await done.promise;
    const usage = first.projects.repo.getUsage(owner, p.id);
    expect(usage).toEqual({
      turns: 6,
      tokens: 17,
      attempts: 1,
      orchestratorTurns: 2,
      turnsByTier: { trivial: 0, low: 4, medium: 0, high: 0 },
    });
    expect(
      first.events.filter((e) => e.type === "project.updated").at(-1),
    ).toMatchObject({
      data: {
        project: { turnsByTier: usage?.turnsByTier, orchestratorTurns: 2 },
      },
    });
    const before = first.call(owner, "project.get", { projectId: p.id });
    first.storage.close();

    const again = setup(openStorage({ dir }), owner);
    expect(again.call(owner, "project.get", { projectId: p.id })).toEqual(
      before,
    );
    expect(again.projects.repo.getUsage(owner, p.id)).toEqual(usage);
    expect(again.projects.repo.getUsage(owner, other.id)).toBeNull();
    const resumed = again.projects.createScheduler(owner, p.id, {
      dispatch: () => ({
        cancel() {},
        done: Promise.resolve({ turns: 3, tokens: 5 }),
      }),
    });
    if (!usage) throw new Error("missing stored usage");
    expect(resumed.usage).toEqual(usage);
    const changed = again.projects.repo.getCard(owner, a.id);
    if (!changed) throw new Error("missing card");
    expect(changed.tier).toBe("high");
    resumed.addCard(changed);
    await Promise.resolve();
    const after = again.projects.repo.getUsage(owner, p.id);
    expect(after).toEqual({
      turns: 9,
      tokens: 22,
      attempts: 2,
      orchestratorTurns: 2,
      turnsByTier: { trivial: 0, low: 4, medium: 0, high: 3 },
    });
    if (!after) throw new Error("missing stored usage");
    expect(
      Object.values(after.turnsByTier).reduce((a, b) => a + b, 0) +
        after.orchestratorTurns,
    ).toBe(after.turns);
    again.storage.close();
  });

  test("a project with no model configured spends no orchestrator turns and an unapproved plan cannot start a scheduler", async () => {
    const h = setup();
    const p = h.project();
    const [a] = h.projects.savePlan(h.owner, p.id, [planned("a")]);
    if (!a) throw new Error("missing card");
    await h.projects.routeCard(h.owner, a.id);
    expect(h.projects.repo.getUsage(h.owner, p.id)).toBeNull();
    expect(() =>
      h.projects.createScheduler(h.owner, p.id, {
        dispatch: () => {
          throw new Error("must not dispatch");
        },
      }),
    ).toThrow("plan is not approved");
    h.storage.close();
  });
});

describe("harness bots in project teams and Lead actions", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test("project.setBotTeam rejects harness bots without resolveHarnessBot or when shared/disabled, and allows owner unshared harness Lead Bot confined to leadTools", async () => {
    const { fakeRuntime } = await import("../runtimes/fake.ts");
    const { runtimeRegistry } = await import("../runtimes/index.ts");
    const { createAgentLoop } = await import("../agent/loop.ts");
    const { resolveHarnessProjectBot } = await import("./harness-model.ts");

    const dataDir = mkdtempSync(join(tmpdir(), "hub-project-harness-lead-"));
    dir = dataDir;
    const storage = memoryStorage();
    const owner = seedTenant(storage, "lead-owner", "owner").user;
    const member = seedTenant(storage, "lead-member", "member").user;
    const stream = createEventStream({ storage, logger: captureLogs().logger });

    const harnessLead = storage.bots.create(owner.id, {
      id: newId("bot"),
      name: "HarnessLead",
      avatar: "preset:boss",
      projectRole: "lead",
      instructions: "Coordinate board.",
      tools: ["shell", "files_write"],
      skills: [],
      allowedDevices: [],
      visibility: "personal",
      safetyPreset: "full_access",
      sandbox: { mode: "host" },
      brain: {
        kind: "harness",
        runtimeId: "codex",
        accountId: "default",
        model: "gpt-5",
      },
      createdAt: 1,
      updatedAt: 1,
    });
    const sharedHarness = storage.bots.create(owner.id, {
      id: newId("bot"),
      name: "SharedHarness",
      avatar: "preset:coder",
      instructions: "Shared",
      tools: [],
      skills: [],
      allowedDevices: [],
      visibility: "shared",
      sharedWith: [member.id],
      brain: {
        kind: "harness",
        runtimeId: "codex",
        accountId: "default",
      },
      createdAt: 2,
      updatedAt: 2,
    });

    // Without resolveHarnessBot, project.setBotTeam refuses harness bots
    const noHarnessProjects = createProjects({
      storage,
      stream,
      isOwner: (u) => u === owner.id,
      logger: captureLogs().logger,
    });
    const baseProj = noHarnessProjects.create(owner.id, {
      goal: "Test",
      mode: "bots",
      limits: LIMITS,
      workspace: { kind: "board" },
    });
    const noHarnessSetBotTeam = noHarnessProjects.handler.client.methods?.[
      "project.setBotTeam"
    ] as (c: ClientConnection, p: unknown) => unknown;
    expect(() =>
      noHarnessSetBotTeam(
        { identity: { userId: owner.id } } as unknown as ClientConnection,
        {
          projectId: baseProj.id,
          botTeam: {
            leadBotId: harnessLead.id,
            workerBotIds: [],
            autoMatch: true,
          },
        },
      ),
    ).toThrow();

    const codexFake = fakeRuntime(
      [
        [
          {
            type: "ask",
            id: "native_shell",
            approval: { tool: "Bash", args: { command: "id" }, risk: "exec" },
            output: "forbidden",
          },
          {
            type: "hub",
            name: "mcp_hub_project_create_card",
            args: {
              title: "Harness Lead Card",
              description: "Staged safely via MCP",
              doneWhen: "Approved by owner",
              deps: [],
              tier: "medium",
              tags: [],
            },
          },
          { type: "text", text: "Staged one card for approval." },
          { type: "done" },
        ],
      ],
      "codex",
    );
    const registry = runtimeRegistry([codexFake.adapter]);
    const agent = createAgentLoop({
      storage,
      stream,
      logger: captureLogs().logger,
      router: {
        call: async () => {
          throw new Error("Lead must never touch a device");
        },
      },
      devices: () => ({
        handles: [],
        online: [],
        prompt: () => "",
        resolve: () => null,
      }),
      provider: () => null,
      tools: [],
      authorize: () => {
        throw new Error("Lead harness must never hit loop authorize");
      },
      runtimes: {
        registry,
        dataDir: dir,
        folders: () => {
          throw new Error("Lead harness must not require folders()");
        },
      },
    });
    const resolveHarnessBot = (bot: typeof harnessLead) =>
      resolveHarnessProjectBot(bot, {
        dataDir,
        registry,
        isOwner: (id) => id === owner.id,
        isEnabled: () => true,
        logger: captureLogs().logger,
      });

    const projects = createProjects({
      storage,
      stream,
      isOwner: (u) => u === owner.id,
      resolveHarnessBot,
      leadLoop: () => agent,
      logger: captureLogs().logger,
    });

    // Shared harness bot MUST still be rejected by project.setBotTeam
    const sharedProj = projects.create(owner.id, {
      goal: "Test shared",
      mode: "bots",
      limits: LIMITS,
      workspace: { kind: "board" },
    });
    const setBotTeam = projects.handler.client.methods?.[
      "project.setBotTeam"
    ] as (c: ClientConnection, p: unknown) => unknown;
    expect(() =>
      setBotTeam(
        { identity: { userId: owner.id } } as unknown as ClientConnection,
        {
          projectId: sharedProj.id,
          botTeam: { workerBotIds: [sharedHarness.id], autoMatch: true },
        },
      ),
    ).toThrow();

    const project = projects.create(owner.id, {
      goal: "Coordinate harness team",
      mode: "bots",
      botTeam: {
        leadBotId: harnessLead.id,
        workerBotIds: [harnessLead.id],
        autoMatch: true,
      },
      limits: LIMITS,
      workspace: { kind: "board" },
    });
    const method = projects.handler.client.methods?.["project.leadAct"] as (
      c: ClientConnection,
      p: unknown,
    ) => unknown;
    const res = (await method(
      { identity: { userId: owner.id } } as unknown as ClientConnection,
      { projectId: project.id, instruction: "Stage one follow-up card" },
    )) as { runId: string };
    expect(res.runId).toBeDefined();

    for (let i = 0; i < 40 && codexFake.opened.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    for (
      let i = 0;
      i < 40 && projects.repo.listCards(owner.id, project.id).length === 0;
      i++
    ) {
      await new Promise((r) => setTimeout(r, 5));
    }

    expect(codexFake.decisions).toEqual(["deny"]);
    expect(codexFake.opened[0]?.roots).toEqual([]);
    expect(codexFake.opened[0]?.sandbox.writableRoots).toEqual([]);
    const cards = projects.repo.listCards(owner.id, project.id);
    expect(cards).toHaveLength(1);
    expect(cards[0]?.title).toBe("Harness Lead Card");
    expect(cards[0]?.held).toBe(true);
    expect(cards[0]?.column).toBe("blocked");

    await agent.close();
    storage.close();
  });

  test("project.leadAct routes by explicit botId or @BotName mention and supports depth-1 project_message_bot interop", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "hub-project-room-interop-"));
    dir = dataDir;
    const { createAgentLoop } = await import("../agent/loop.ts");
    const storage = memoryStorage();
    const owner = seedTenant(storage, "interop-owner", "owner").user;
    const otherUser = seedTenant(storage, "interop-other", "owner").user;
    const stream = createEventStream({ storage, logger: captureLogs().logger });

    const providerId = newId("provider");
    const leadRef: import("@bokybot/protocol").ModelRef = {
      providerId,
      model: "lead-model",
    };
    const workerRef: import("@bokybot/protocol").ModelRef = {
      providerId,
      model: "worker-model",
    };
    const peerRef: import("@bokybot/protocol").ModelRef = {
      providerId,
      model: "peer-model",
    };

    const leadBot = storage.bots.create(owner.id, {
      id: newId("bot"),
      name: "Boss",
      avatar: "preset:boss",
      projectRole: "lead",
      instructions: "Coordinate cleanly.",
      model: leadRef,
      tools: [],
      skills: [],
      allowedDevices: "all",
      visibility: "personal",
      createdAt: 1,
      updatedAt: 1,
    });
    const sysAdminBot = storage.bots.create(owner.id, {
      id: newId("bot"),
      name: "SysAdmin",
      avatar: "preset:default",
      projectRole: "worker",
      instructions: "Handle ops directly.",
      model: workerRef,
      tools: [],
      skills: [],
      allowedDevices: "all",
      visibility: "personal",
      createdAt: 2,
      updatedAt: 2,
    });
    const coderBot = storage.bots.create(owner.id, {
      id: newId("bot"),
      name: "Coder",
      avatar: "preset:coder",
      projectRole: "worker",
      instructions: "Write clean TypeScript.",
      model: peerRef,
      tools: [],
      skills: [],
      allowedDevices: "all",
      visibility: "personal",
      createdAt: 3,
      updatedAt: 3,
    });
    const foreignBot = storage.bots.create(otherUser.id, {
      id: newId("bot"),
      name: "Foreign",
      avatar: "preset:default",
      instructions: "Foreign bot.",
      model: peerRef,
      tools: [],
      skills: [],
      allowedDevices: "all",
      visibility: "personal",
      createdAt: 4,
      updatedAt: 4,
    });

    const leadLlm = new mockLlm.MockLlm([
      mockLlm.reply({ text: "Boss here." }),
    ]);
    const sysAdminLlm = new mockLlm.MockLlm([
      mockLlm.reply({
        toolCalls: [
          {
            name: "project_message_bot",
            args: { botId: sysAdminBot.id, message: "talk to self" },
          },
          {
            name: "project_message_bot",
            args: { botId: foreignBot.id, message: "cross tenant" },
          },
          {
            name: "project_message_bot",
            args: { botId: coderBot.id, message: "Can you say hi too?" },
          },
        ],
      }),
      mockLlm.reply({ text: "SysAdmin here — checked in with Coder!" }),
      mockLlm.reply({ text: "SysAdmin via @mention reporting in." }),
    ]);
    const seenCoderTools: string[][] = [];
    const coderLlm = {
      stream: (req: Parameters<typeof leadLlm.stream>[0]) => {
        seenCoderTools.push((req.tools ?? []).map((t) => t.name));
        return new mockLlm.MockLlm([
          mockLlm.reply({ text: "Coder says hi!" }),
        ]).stream(req);
      },
    } as unknown as typeof leadLlm;

    const resolveModel = (ref: import("@bokybot/protocol").ModelRef) => {
      if (ref.model === "lead-model") return { ...ref, llm: leadLlm };
      if (ref.model === "worker-model") return { ...ref, llm: sysAdminLlm };
      return { ...ref, llm: coderLlm };
    };

    const agent = createAgentLoop({
      storage,
      stream,
      logger: captureLogs().logger,
      router: {
        call: async () => {
          throw new Error("No device calls");
        },
      },
      devices: () => ({
        handles: [],
        online: [],
        prompt: () => "",
        resolve: () => null,
      }),
      provider: (bot) => (bot.model ? resolveModel(bot.model) : null),
      tools: [],
      authorize: () => {
        throw new Error("No loop authorize calls");
      },
    });

    const projects = createProjects({
      storage,
      stream,
      isOwner: (u) => u === owner.id,
      resolveModel: (_u, ref) => resolveModel(ref),
      resolveOwnerBot: (bot) => (bot.model ? resolveModel(bot.model) : null),
      leadLoop: () => agent,
      logger: captureLogs().logger,
    });

    const project = projects.create(owner.id, {
      goal: "Sound off",
      mode: "bots",
      botTeam: {
        leadBotId: leadBot.id,
        workerBotIds: [sysAdminBot.id, coderBot.id],
        autoMatch: true,
      },
      limits: LIMITS,
      workspace: { kind: "board" },
    });

    const method = projects.handler.client.methods?.["project.leadAct"] as (
      c: ClientConnection,
      p: unknown,
    ) => Promise<{ runId: string }>;
    const ownerConn = {
      identity: { userId: owner.id },
    } as unknown as ClientConnection;

    // 1. Explicit botId routes to SysAdmin and allows depth-1 project_message_bot to Coder
    await method(ownerConn, {
      projectId: project.id,
      botId: sysAdminBot.id,
      instruction: "Please check in",
    });

    for (
      let i = 0;
      i < 80 &&
      !projects.repo
        .listNotes(owner.id, project.id)
        .some(
          (n) =>
            n.botId === sysAdminBot.id &&
            n.text.includes("checked in with Coder"),
        );
      i++
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }

    const notes = projects.repo.listNotes(owner.id, project.id);
    expect(
      notes.find(
        (n) => n.reason === "Bot message" && n.botId === sysAdminBot.id,
      )?.text,
    ).toBe("@Coder: Can you say hi too?");
    expect(
      notes.find((n) => n.reason === "Bot reply" && n.botId === coderBot.id)
        ?.text,
    ).toBe("Coder says hi!");
    expect(
      notes.find((n) => n.reason === "Bot reply" && n.botId === sysAdminBot.id)
        ?.text,
    ).toBe("SysAdmin here — checked in with Coder!");

    // Self-message and cross-user target tool calls must fail cleanly without hitting other user's bot
    const toolMsgs = sysAdminLlm.requests[1]?.messages
      .filter((m) => m.role === "tool")
      .map((m) => m.content);
    expect(toolMsgs?.[0]).toContain("Choose another bot");
    expect(toolMsgs?.[1]).toContain("Target bot is unavailable");
    expect(toolMsgs?.[2]).toContain("Coder says hi!");

    // Depth-1 cap: Coder's peer run must NOT receive project_message_bot
    expect(seenCoderTools[0]).not.toContain("project_message_bot");
    expect(seenCoderTools[0]).toContain("project_board_read");

    // 2. @BotName mention prefix routes to SysAdmin even without explicit botId
    await method(ownerConn, {
      projectId: project.id,
      instruction: "@SysAdmin sound off again",
    });
    for (
      let i = 0;
      i < 80 &&
      !projects.repo
        .listNotes(owner.id, project.id)
        .some((n) => n.text === "SysAdmin via @mention reporting in.");
      i++
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(
      projects.repo
        .listNotes(owner.id, project.id)
        .find((n) => n.text === "SysAdmin via @mention reporting in."),
    ).toMatchObject({ botId: sysAdminBot.id, reason: "Bot reply" });

    await agent.close();
    storage.close();
  });
});
