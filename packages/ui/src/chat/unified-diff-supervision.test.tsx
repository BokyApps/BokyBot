import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type { TraceStep } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { LiveSupervisionBar, pairRunToolCalls } from "./LiveSupervisionBar.tsx";
import {
  buildUnifiedDiffFromEdit,
  extractToolStepDiffs,
  parseUnifiedDiff,
  UnifiedDiffView,
} from "./UnifiedDiffView.tsx";

withDom();

afterEach(() => rtl.cleanup());

const SAMPLE_GIT_DIFF = `diff --git a/src/auth.ts b/src/auth.ts
index 1111111..2222222 100644
--- a/src/auth.ts
+++ b/src/auth.ts
@@ -10,4 +10,5 @@ export function verify() {
   const token = readHeader();
-  if (!token) return false;
+  if (!token || token.length < 8) return false;
+  auditCheck(token);
   return true;
 }
diff --git a/src/new-helper.ts b/src/new-helper.ts
new file mode 100644
--- /dev/null
+++ b/src/new-helper.ts
@@ -0,0 +1,2 @@
+export const READY = true;
+export const payload = "<img src=x onerror=alert(1)>";
`;

describe("UnifiedDiffView parser & safe renderer", () => {
  test("parseUnifiedDiff parses multi-file git diffs with exact line numbers and +/- stats", () => {
    const files = parseUnifiedDiff(SAMPLE_GIT_DIFF);
    expect(files).toHaveLength(2);

    const first = files[0];
    expect(first?.path).toBe("src/auth.ts");
    expect(first?.status).toBe("modified");
    expect(first?.additions).toBe(2);
    expect(first?.deletions).toBe(1);
    const lines = first?.hunks[0]?.lines ?? [];
    expect(lines[0]).toEqual({
      kind: "context",
      text: "  const token = readHeader();",
      oldLine: 10,
      newLine: 10,
    });
    expect(lines[1]).toEqual({
      kind: "del",
      text: "  if (!token) return false;",
      oldLine: 11,
    });
    expect(lines[2]).toEqual({
      kind: "add",
      text: "  if (!token || token.length < 8) return false;",
      newLine: 11,
    });

    const second = files[1];
    expect(second?.path).toBe("src/new-helper.ts");
    expect(second?.status).toBe("added");
    expect(second?.additions).toBe(2);
    expect(second?.deletions).toBe(0);
  });

  test("buildUnifiedDiffFromEdit & extractToolStepDiffs synthesize hunks and escape hostile HTML as inert text", () => {
    const file = buildUnifiedDiffFromEdit(
      "packages/ui/App.tsx",
      "const a = 1;\nconst b = 2;\n",
      'const a = 1;\nconst b = "<script>alert(1)</script>";\n',
    );
    expect(file.additions).toBe(1);
    expect(file.deletions).toBe(1);

    const extracted = extractToolStepDiffs("files_edit", {
      path: "src/config.ts",
      oldText: "debug: false",
      newText: "debug: true",
    });
    expect(extracted).toHaveLength(1);
    expect(extracted[0]?.path).toBe("src/config.ts");

    const html = renderToStaticMarkup(
      <UnifiedDiffView files={[...parseUnifiedDiff(SAMPLE_GIT_DIFF), file]} />,
    );
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<svg");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });
});

describe("LiveSupervisionBar & pairRunToolCalls", () => {
  const callStep: TraceStep = {
    id: f.ids.step(1),
    userId: f.ids.owner,
    runId: f.run.id,
    conversationId: f.conversation.id,
    index: 0,
    startedAt: f.run.startedAt,
    kind: "tool_call",
    callId: f.ids.call1,
    tool: "files_edit",
    risk: "write",
    deviceId: f.pc.id,
    args: {
      path: "src/server.ts",
      oldText: "port = 3000",
      newText: "port = 8080",
    },
  };

  const resultStep: TraceStep = {
    id: f.ids.step(2),
    userId: f.ids.owner,
    runId: f.run.id,
    conversationId: f.conversation.id,
    index: 1,
    startedAt: f.run.startedAt + 100,
    endedAt: f.run.startedAt + 450,
    kind: "tool_result",
    callId: f.ids.call1,
    status: "ok",
    output: "Updated src/server.ts",
    truncated: false,
    trust: "trusted",
  };

  test("pairs streaming tool calls with results, renders inline unified diffs, and stops active run", () => {
    const running = pairRunToolCalls([callStep]);
    expect(running[0]?.status).toBe("running");
    expect(running[0]?.diffs).toHaveLength(1);

    const settled = pairRunToolCalls([callStep, resultStep]);
    expect(settled[0]?.status).toBe("ok");

    const stopped: string[] = [];
    const view = rtl.render(
      <LiveSupervisionBar
        run={{ ...f.run, status: "running", finishedAt: undefined }}
        steps={[callStep, resultStep]}
        devices={[f.pc]}
        onStopRun={(id) => stopped.push(id)}
      />,
    );

    expect(view.getByTestId("live-supervision-bar").textContent).toContain(
      "files_edit",
    );
    rtl.fireEvent.click(view.getByRole("button", { name: /Inspect tools/ }));
    expect(view.getByTestId("unified-diff-view").textContent).toContain(
      "src/server.ts",
    );

    rtl.fireEvent.click(view.getByRole("button", { name: /Stop/ }));
    expect(stopped).toEqual([f.run.id]);

    const cancelled = pairRunToolCalls([callStep], "cancelled");
    expect(cancelled[0]?.status).toBe("cancelled");
    const failed = pairRunToolCalls([callStep], "failed");
    expect(failed[0]?.status).toBe("error");
  });
});
