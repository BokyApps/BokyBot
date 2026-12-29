import { describe, expect, test } from "bun:test";
import type { RunId } from "@bokybot/protocol";
import {
  clearRunTaintProvenance,
  getRunTaintProvenance,
  hasRunWrittenFiles,
  isRunExternallyTainted,
  mergeTaintOrigin,
  recordRunTaintProvenance,
} from "./provenance.ts";

describe("unified per-run taint provenance", () => {
  test("mergeTaintOrigin is monotonic across clean < config_only < local_workspace < external", () => {
    expect(mergeTaintOrigin("clean", "config_only")).toBe("config_only");
    expect(mergeTaintOrigin("config_only", "local_workspace")).toBe(
      "local_workspace",
    );
    expect(mergeTaintOrigin("local_workspace", "external")).toBe("external");
    expect(mergeTaintOrigin("external", "config_only")).toBe("external");
    expect(mergeTaintOrigin("local_workspace", "clean")).toBe(
      "local_workspace",
    );
  });

  test("pinned wiki (config_only memory) keeps isRunExternallyTainted false; unpinned memory or web flips it true", () => {
    const runId = "run_prov_pinned_1" as RunId;
    try {
      recordRunTaintProvenance(runId, {
        origin: "config_only",
        sources: ["memory"],
        tainted: true,
        externalTaint: false,
        active: true,
      });
      expect(getRunTaintProvenance(runId)).toEqual({
        origin: "config_only",
        sources: ["memory"],
        tainted: true,
        externalTaint: false,
        wroteInRun: false,
      });
      expect(
        isRunExternallyTainted(runId, { taintSources: ["memory"] }, true),
      ).toBe(false);

      // Adding a local workspace file read escalates to local_workspace without marking external.
      recordRunTaintProvenance(runId, {
        origin: "local_workspace",
        sources: ["memory", "file"],
        tainted: true,
        externalTaint: false,
        wroteInRun: true,
        active: true,
      });
      expect(hasRunWrittenFiles(runId)).toBe(true);
      expect(
        isRunExternallyTainted(
          runId,
          { taintSources: ["memory", "file"] },
          true,
        ),
      ).toBe(false);

      // Unrecorded external source on run record fails closed immediately.
      expect(
        isRunExternallyTainted(
          runId,
          { taintSources: ["memory", "web"] },
          true,
        ),
      ).toBe(true);

      // Escalating to external (e.g. unpinned wiki read) sticks permanently.
      recordRunTaintProvenance(runId, {
        origin: "external",
        sources: ["memory"],
        tainted: true,
        externalTaint: true,
        active: true,
      });
      expect(
        isRunExternallyTainted(runId, { taintSources: ["memory"] }, true),
      ).toBe(true);
    } finally {
      clearRunTaintProvenance(runId);
    }
  });

  test("unrecorded run provenance fails closed", () => {
    const unknownRun = "run_prov_unknown_1" as RunId;
    expect(
      isRunExternallyTainted(unknownRun, { taintSources: ["memory"] }, true),
    ).toBe(true);
    expect(
      isRunExternallyTainted(unknownRun, { taintSources: ["file"] }, false),
    ).toBe(false);
  });

  test("inactive run eviction does not prematurely drop active runs", () => {
    const activeRun = "run_prov_active_keep" as RunId;
    const inactiveRuns: RunId[] = [];
    try {
      recordRunTaintProvenance(activeRun, {
        origin: "config_only",
        sources: ["memory"],
        tainted: true,
        externalTaint: false,
        active: true,
      });
      for (let i = 0; i < 1100; i++) {
        const id = `run_prov_inactive_${i}` as RunId;
        inactiveRuns.push(id);
        recordRunTaintProvenance(id, {
          origin: "local_workspace",
          sources: ["file"],
          tainted: true,
          externalTaint: false,
        });
      }
      expect(getRunTaintProvenance(activeRun)?.origin).toBe("config_only");
      expect(
        isRunExternallyTainted(activeRun, { taintSources: ["memory"] }, true),
      ).toBe(false);
    } finally {
      clearRunTaintProvenance(activeRun);
      for (const id of inactiveRuns) clearRunTaintProvenance(id);
    }
  });
});
