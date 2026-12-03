import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type DevTeam,
  ErrorCode,
  type ModelRef,
  newId,
  type ProviderId,
  RpcError,
  type UserId,
} from "@bokybot/protocol";
import { assembleHub } from "../assemble.ts";
import type { ClientConnection } from "../connection.ts";
import { createLogger } from "../log.ts";
import { memoryStorage, seedTenant, T0 } from "../storage/testing.ts";
import { testConfig } from "../testing.ts";
import { createDevTeamService, type DevTeamService } from "./service.ts";

function harness() {
  const storage = memoryStorage();
  const owner = seedTenant(storage, "owner", "owner");
  const member = seedTenant(storage, "member");
  // A tested provider knows its models (H-16); give the owner a few to choose from.
  storage.providers.update(owner.user.id, owner.provider.id, {
    models: ["tf-a", "tf-b", "tf-c"],
  });
  const isOwner = (id: UserId) => id === owner.user.id;
  return {
    storage,
    owner,
    member,
    isOwner,
    devTeams: createDevTeamService({ storage, isOwner, now: () => T0 }),
  };
}

const ref = (providerId: ProviderId, model: string): ModelRef => ({
  providerId,
  model,
});

/** Three worker tiers with two distinct models, and a third model to orchestrate. */
function validTeam(providerId: ProviderId): DevTeam {
  return {
    tiers: {
      high: ref(providerId, "tf-a"),
      medium: ref(providerId, "tf-b"),
      low: ref(providerId, "tf-a"),
    },
    orchestrator: ref(providerId, "tf-c"),
  };
}

async function failure(fn: () => unknown): Promise<RpcError> {
  try {
    await fn();
  } catch (e) {
    if (e instanceof RpcError) return e;
    throw e;
  }
  throw new Error("expected an RpcError");
}

describe("the owner's dev team (H-69)", () => {
  test("set and get round-trip a valid team, and the last set wins", () => {
    const { owner, devTeams } = harness();
    expect(devTeams.get(owner.user.id)).toEqual({ team: null });
    const team = validTeam(owner.provider.id);
    expect(devTeams.set(owner.user.id, team)).toEqual({ team });
    expect(devTeams.get(owner.user.id)).toEqual({ team });

    const four: DevTeam = {
      ...team,
      tiers: { ...team.tiers, trivial: ref(owner.provider.id, "tf-c") },
    };
    devTeams.set(owner.user.id, four);
    expect(devTeams.get(owner.user.id)).toEqual({ team: four });
  });

  test("a team whose worker tiers share one model is refused, whatever the orchestrator, and nothing is stored", async () => {
    const { owner, devTeams } = harness();
    const p = owner.provider.id;
    const err = await failure(() =>
      devTeams.set(owner.user.id, {
        tiers: {
          high: ref(p, "tf-a"),
          medium: ref(p, "tf-a"),
          low: ref(p, "tf-a"),
        },
        orchestrator: ref(p, "tf-b"),
      }),
    );
    expect(err.code).toBe(ErrorCode.InvalidParams);
    expect(err.message).toContain("two distinct models");
    expect(devTeams.get(owner.user.id)).toEqual({ team: null });
  });

  test("the same model on two providers is still one model, so it can't review itself (H-75)", async () => {
    const { storage, owner, devTeams } = harness();
    const second = storage.providers.create(owner.user.id, {
      id: newId("provider"),
      scope: "user",
      kind: "openai-compatible",
      name: "second provider",
      baseUrl: "https://api.example.com/v1",
      auth: "api_key",
      secretRef: "vault:second",
      models: ["tf-a"],
      enabled: true,
      createdAt: T0,
    });
    const err = await failure(() =>
      devTeams.set(owner.user.id, {
        tiers: {
          high: ref(owner.provider.id, "tf-a"),
          medium: ref(second.id, "tf-a"),
          low: ref(owner.provider.id, "tf-a"),
        },
        orchestrator: ref(owner.provider.id, "tf-c"),
      }),
    );
    expect(err.code).toBe(ErrorCode.InvalidParams);
    expect(devTeams.get(owner.user.id)).toEqual({ team: null });
  });

  test("a model the owner can't use is refused by field, never echoing it, and nothing is stored", async () => {
    const { owner, member, devTeams } = harness();
    const team = validTeam(owner.provider.id);
    const cases: [string, DevTeam][] = [
      // A model the owner's provider doesn't list.
      [
        "tiers.low",
        {
          ...team,
          tiers: { ...team.tiers, low: ref(owner.provider.id, "secret-x") },
        },
      ],
      // A member's private provider (SEC-60): not the owner's to spend.
      [
        "orchestrator",
        { ...team, orchestrator: ref(member.provider.id, "m1") },
      ],
      // A provider that doesn't exist.
      [
        "tiers.high",
        {
          ...team,
          tiers: { ...team.tiers, high: ref(newId("provider"), "tf-a") },
        },
      ],
    ];
    for (const [field, bad] of cases) {
      const err = await failure(() => devTeams.set(owner.user.id, bad));
      expect(err.code).toBe(ErrorCode.InvalidParams);
      expect(err.message).toStartWith(`${field}:`);
      expect(err.message).not.toContain("secret-x");
      expect(err.message).not.toContain(member.provider.id);
    }
    expect(devTeams.get(owner.user.id)).toEqual({ team: null });
  });

  test("a disabled provider is not one the owner can use", async () => {
    const { storage, owner, devTeams } = harness();
    storage.providers.update(owner.user.id, owner.provider.id, {
      enabled: false,
    });
    const err = await failure(() =>
      devTeams.set(owner.user.id, validTeam(owner.provider.id)),
    );
    expect(err.code).toBe(ErrorCode.InvalidParams);
  });

  test("fallback lists round-trip with the team, and an unknown fallback model is refused at save, never echoed (H-83)", async () => {
    const { owner, devTeams } = harness();
    const p = owner.provider.id;
    // Set with fallbacks, get them back unchanged: the owner's list is the one H-83 runs.
    const withFallbacks: DevTeam = {
      ...validTeam(p),
      fallbacks: {
        high: [ref(p, "tf-b")],
        medium: [ref(p, "tf-a"), ref(p, "tf-c")],
      },
    };
    expect(devTeams.set(owner.user.id, withFallbacks)).toEqual({
      team: withFallbacks,
    });
    expect(devTeams.get(owner.user.id)).toEqual({ team: withFallbacks });

    // Then a fallback whose model the provider doesn't list: refused by field, nothing
    // echoed, and the earlier team (with fallbacks) stands.
    const bad: DevTeam = {
      ...withFallbacks,
      fallbacks: { low: [ref(p, "secret-x")] },
    };
    const err = await failure(() => devTeams.set(owner.user.id, bad));
    expect(err.code).toBe(ErrorCode.InvalidParams);
    expect(err.message).toStartWith("fallbacks.low:");
    expect(err.message).not.toContain("secret-x");
    expect(devTeams.get(owner.user.id)).toEqual({ team: withFallbacks });
  });

  test("a model name with a control or invisible character is refused, never echoed (H-83)", async () => {
    const { owner, devTeams } = harness();
    const p = owner.provider.id;
    // Written as code points, so this file stays readable: a control character, a bidi
    // override and a zero-width space in a model name.
    const hostile = [
      `tf-a${String.fromCharCode(0)}`,
      `tf-a${String.fromCodePoint(0x202e)}b`,
      `tf-a${String.fromCodePoint(0x200b)}b`,
    ];
    for (const model of hostile) {
      // In a tier, and in a fallback list: one rule for every name in the team.
      for (const team of [
        {
          ...validTeam(p),
          tiers: { ...validTeam(p).tiers, high: ref(p, model) },
        },
        { ...validTeam(p), fallbacks: { high: [ref(p, model)] } },
      ]) {
        const err = await failure(() => devTeams.set(owner.user.id, team));
        expect(err.code).toBe(ErrorCode.InvalidParams);
        expect(err.message).toContain("control, bidi or invisible character");
        expect(err.message).not.toContain(model);
      }
    }
    expect(devTeams.get(owner.user.id)).toEqual({ team: null });
  });

  test("a malformed team from a direct caller is refused as InvalidParams, not a crash", async () => {
    const { owner, devTeams } = harness();
    // Only a direct caller can reach `set` with this: the dispatcher shape-checks the wire
    // path first, so this pins that `set` fails closed on its own too.
    const malformed = {
      tiers: { high: ref(owner.provider.id, "tf-a") },
      orchestrator: ref(owner.provider.id, "tf-c"),
    } as unknown as DevTeam;
    const err = await failure(() => devTeams.set(owner.user.id, malformed));
    expect(err.code).toBe(ErrorCode.InvalidParams);
    expect(err.message).toContain("team");
    expect(devTeams.get(owner.user.id)).toEqual({ team: null });
  });

  test("a storage failure propagates instead of being reported as a bad team", () => {
    const { owner, storage, isOwner } = harness();
    const broken = createDevTeamService({
      isOwner,
      storage: {
        devTeams: storage.devTeams,
        providers: {
          ...storage.providers,
          getUsable: () => {
            throw new Error("the database is gone");
          },
        },
      },
    });
    expect(() =>
      broken.set(owner.user.id, validTeam(owner.provider.id)),
    ).toThrow("the database is gone");
  });
});

describe("devTeam.get and devTeam.set over the wire (P-11)", () => {
  const conn = (userId: UserId) =>
    ({ identity: { userId } }) as unknown as ClientConnection;
  const call = (
    service: DevTeamService,
    name: "devTeam.get" | "devTeam.set",
    userId: UserId,
    params: unknown,
  ) => {
    const fn = (service.handler.client.methods as Record<string, unknown>)[
      name
    ];
    if (typeof fn !== "function") throw new Error(`${name} is not registered`);
    return (fn as (c: ClientConnection, p: unknown) => unknown)(
      conn(userId),
      params,
    );
  };

  test("the owner sets and gets the team as the session's user", () => {
    const { owner, devTeams } = harness();
    const team = validTeam(owner.provider.id);
    expect(call(devTeams, "devTeam.set", owner.user.id, { team })).toEqual({
      team,
    });
    expect(call(devTeams, "devTeam.get", owner.user.id, {})).toEqual({ team });
  });

  test("a member's devTeam.get and devTeam.set answer Forbidden, reading and changing nothing", async () => {
    const { storage, owner, member, devTeams } = harness();
    const team = validTeam(owner.provider.id);
    devTeams.set(owner.user.id, team);
    // A valid team for the member, so only the role can be what refuses it.
    storage.providers.update(member.user.id, member.provider.id, {
      models: ["m1", "m2"],
    });
    const mine: DevTeam = {
      tiers: {
        high: ref(member.provider.id, "m1"),
        medium: ref(member.provider.id, "m2"),
        low: ref(member.provider.id, "m1"),
      },
      orchestrator: ref(member.provider.id, "m1"),
    };
    for (const [name, params] of [
      ["devTeam.get", {}],
      ["devTeam.set", { team: mine }],
      ["devTeam.set", { team }],
    ] as const) {
      const err = await failure(() =>
        call(devTeams, name, member.user.id, params),
      );
      expect(err.code).toBe(ErrorCode.Forbidden);
      expect(err.message).not.toContain(owner.provider.id);
    }
    expect(storage.devTeams.get(member.user.id)).toBeNull();
    expect(devTeams.get(owner.user.id)).toEqual({ team });
  });
});

describe("no tool reads or writes the dev team (INV-08)", () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const c of cleanups.splice(0)) await c();
  });

  test("the assembled Hub's bot tool registry has no devTeam tool", async () => {
    const dir = mkdtempSync(join(tmpdir(), "h69-"));
    const hub = await assembleHub(testConfig({ dataDir: dir }), {
      logger: createLogger({ level: "error", sink: () => {} }),
    });
    cleanups.push(async () => {
      await hub.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const names = [...hub.toolNames];
    // The real registry, not an empty list passing by accident.
    expect(names.length).toBeGreaterThan(10);
    expect(names.filter((n) => /dev_?team/i.test(n))).toEqual([]);
  });
});
