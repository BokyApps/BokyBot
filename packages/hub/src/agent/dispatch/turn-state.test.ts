import { describe, expect, test } from "bun:test";
import type { TrustSource } from "@bokybot/protocol";
import { type TurnProvenance, TurnState } from "./turn-state.ts";

const PROVENANCE: TurnProvenance = {
  trigger: "user",
  unattended: false,
  emailRun: false,
  fromRoutine: false,
  delegated: false,
  fromHandoff: false,
};

function fresh(init: Partial<ConstructorParameters<typeof TurnState>[0]> = {}) {
  const written: TrustSource[][] = [];
  const state = new TurnState({
    provenance: PROVENANCE,
    onTaint: (sources) => written.push([...sources]),
    ...init,
  });
  return { state, written };
}

describe("TurnState taint (INV-10, OB-68)", () => {
  test("taint is sticky: a copy of the sources can't change it, and nothing on the object clears it", () => {
    const { state } = fresh();
    state.markTainted(["web"]);
    const copy = state.taintSources;
    copy.length = 0;
    copy.push("file");
    expect(state.taintSources).toEqual(["web"]);
    expect(state.tainted).toBe(true);
    // No method takes a source away: the only writers add.
    const writers = Object.getOwnPropertyNames(TurnState.prototype).filter(
      (name) => /taint/i.test(name),
    );
    expect(writers.sort()).toEqual([
      "externalTaint",
      "markOutsideTaint",
      "markTainted",
      "outsideTaint",
      "taintOrigin",
      "taintSources",
      "tainted",
    ]);
  });

  test("each new source is written once, with every source so far; a repeat or an empty mark writes nothing", () => {
    const { state, written } = fresh();
    expect(state.markTainted([])).toBe(false);
    expect(state.markTainted(["web"])).toBe(true);
    expect(state.markTainted(["web"])).toBe(false);
    expect(state.markTainted(["web", "shell"])).toBe(true);
    expect(written).toEqual([["web"], ["web", "shell"]]);
  });

  test("a config-only read taints without marking outside; the first other mark is outside, for good", () => {
    const { state } = fresh();
    state.markTainted(["user"], { fromConfig: true });
    expect(state.tainted).toBe(true);
    expect(state.outsideTaint).toBe(false);
    // A repeat of a known source from outside still counts as outside.
    state.markTainted(["user"]);
    expect(state.outsideTaint).toBe(true);
    state.markTainted(["skill"], { fromConfig: true });
    expect(state.outsideTaint).toBe(true);
  });

  test("an empty mark is not outside taint", () => {
    const { state } = fresh();
    state.markTainted([]);
    expect(state.outsideTaint).toBe(false);
    expect(state.tainted).toBe(false);
  });

  test("taint carried in from the run record counts as outside, since its origin is unknown (fail closed)", () => {
    const { state, written } = fresh({ taintSources: ["model"] });
    expect(state.tainted).toBe(true);
    expect(state.outsideTaint).toBe(true);
    expect(written).toEqual([]);
  });

  test("markOutsideTaint sticks without adding a source", () => {
    const { state } = fresh();
    state.markOutsideTaint();
    expect(state.outsideTaint).toBe(true);
    expect(state.externalTaint).toBe(true);
    expect(state.tainted).toBe(false);
  });

  test("localWorkspace taint marks tainted and outsideTaint without setting externalTaint; external sources stickily flip externalTaint", () => {
    const { state } = fresh();
    state.markTainted(["file"], { localWorkspace: true });
    expect(state.tainted).toBe(true);
    expect(state.outsideTaint).toBe(true);
    expect(state.externalTaint).toBe(false);
    expect(state.taintSources).toEqual(["file"]);

    // Even if localWorkspace is mistakenly passed with a web/email/mcp source, externalTaint fails closed.
    const { state: s2 } = fresh();
    s2.markTainted(["web"], { localWorkspace: true });
    expect(s2.externalTaint).toBe(true);

    // Once an external source arrives on the first state, externalTaint sticks forever.
    state.markTainted(["email"]);
    expect(state.externalTaint).toBe(true);
    state.markTainted(["file"], { localWorkspace: true });
    expect(state.externalTaint).toBe(true);
  });

  test("escalating an already-present source (localWorkspace file -> external, config memory -> external) fires onTaint and returns true", () => {
    const fileRun = fresh();
    expect(fileRun.state.markTainted(["file"], { localWorkspace: true })).toBe(
      true,
    );
    expect(fileRun.state.taintOrigin).toBe("local_workspace");
    expect(fileRun.state.externalTaint).toBe(false);
    expect(fileRun.written).toEqual([["file"]]);

    // Repeat localWorkspace mark is a no-op.
    expect(fileRun.state.markTainted(["file"], { localWorkspace: true })).toBe(
      false,
    );
    expect(fileRun.written).toHaveLength(1);

    // Escalating the same "file" source to external MUST trigger onTaint and return true.
    expect(fileRun.state.markTainted(["file"])).toBe(true);
    expect(fileRun.state.taintOrigin).toBe("external");
    expect(fileRun.state.externalTaint).toBe(true);
    expect(fileRun.written).toEqual([["file"], ["file"]]);

    // Same for pinned wiki ("memory", fromConfig: true) escalating to unpinned wiki ("memory").
    const wikiRun = fresh();
    expect(wikiRun.state.markTainted(["memory"], { fromConfig: true })).toBe(
      true,
    );
    expect(wikiRun.state.taintOrigin).toBe("config_only");
    expect(wikiRun.state.outsideTaint).toBe(false);
    expect(wikiRun.state.externalTaint).toBe(false);
    expect(wikiRun.written).toEqual([["memory"]]);

    expect(wikiRun.state.markTainted(["memory"])).toBe(true);
    expect(wikiRun.state.taintOrigin).toBe("external");
    expect(wikiRun.state.outsideTaint).toBe(true);
    expect(wikiRun.state.externalTaint).toBe(true);
    expect(wikiRun.written).toEqual([["memory"], ["memory"]]);
  });
});

describe("TurnState counters and provenance", () => {
  test("step indexes are one sequence for the run, and turns count on from a resumed card run's", () => {
    const { state } = fresh({ turnsUsed: 3 });
    expect([state.nextStepIndex(), state.nextStepIndex()]).toEqual([0, 1]);
    expect(state.turnsUsed).toBe(3);
    expect(state.countTurn()).toBe(4);
    expect(state.turnsUsed).toBe(4);
  });

  test("the run's one handoff can be claimed once only", () => {
    const { state } = fresh();
    expect(state.handoffStarted).toBe(false);
    expect(state.startHandoff()).toBe(true);
    expect(state.startHandoff()).toBe(false);
    expect(state.handoffStarted).toBe(true);
  });

  test("subagents count up for the run; running delegations go back down but never below zero", () => {
    const { state } = fresh();
    state.startSubagent();
    state.beginDelegation();
    state.beginDelegation();
    state.endDelegation();
    expect(state.subagentsStarted).toBe(1);
    expect(state.delegating).toBe(1);
    state.endDelegation();
    state.endDelegation();
    expect(state.delegating).toBe(0);
  });

  test("decisions are tallied, and the tally handed out is a copy", () => {
    const { state } = fresh();
    state.recordDecision("denied");
    state.recordDecision("grant_allowed");
    state.recordDecision("denied");
    const tally = state.decisions as Record<string, number>;
    tally.denied = 0;
    expect(state.decisions).toMatchObject({ denied: 2, grant_allowed: 1 });
  });

  test("provenance is fixed at the start: neither the caller's object nor the state's own can change it", () => {
    const provenance = { ...PROVENANCE };
    const { state } = fresh({ provenance });
    provenance.unattended = true;
    expect(state.provenance.unattended).toBe(false);
    expect(() => {
      (state.provenance as { unattended: boolean }).unattended = true;
    }).toThrow();
  });

  test("accumulates Computer Use usage immutably and caches logical display dimensions per (device, display)", () => {
    const { state } = fresh();
    expect(state.computerUseUsage).toBeUndefined();

    state.recordComputerUseUsage({
      model: "models/gemini-decision-2",
      calls: 1,
      inputTokens: 900,
      outputTokens: 16,
      cachedInputTokens: 100,
      costUsd: 0.0003,
    });
    state.recordComputerUseUsage({
      model: "models/gemini-decision-2",
      calls: 2,
      inputTokens: 1_100,
      outputTokens: 24,
      costUsd: 0.0004,
    });

    const snap = state.computerUseUsage;
    expect(snap).toEqual({
      model: "models/gemini-decision-2",
      calls: 3,
      inputTokens: 2_000,
      outputTokens: 40,
      cachedInputTokens: 100,
      costUsd: 0.0007,
    });
    if (snap) snap.calls = 999;
    expect(state.computerUseUsage?.calls).toBe(3);

    expect(state.getLogicalDisplaySize("dev_1", "eDP-1")).toBeUndefined();
    state.setLogicalDisplaySize("dev_1", "eDP-1", {
      width: 1920,
      height: 1080,
    });
    state.setLogicalDisplaySize("dev_1", "HDMI-A-1", {
      width: 2560,
      height: 1440,
    });
    expect(state.getLogicalDisplaySize("dev_1", "eDP-1")).toEqual({
      width: 1920,
      height: 1080,
    });
    expect(state.getLogicalDisplaySize("dev_1", "HDMI-A-1")).toEqual({
      width: 2560,
      height: 1440,
    });
    expect(state.getLogicalDisplaySize("dev_2", "eDP-1")).toBeUndefined();
  });
});
