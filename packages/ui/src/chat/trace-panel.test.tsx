/**
 * U-04: what the trace panel shows for a run. Rendered with `react-dom/server`, so the markup
 * is what a reader gets. The tests assert the observable output: the order of steps, the device
 * chip, whether long output starts folded, and that hostile output stays text.
 */
import { describe, expect, test } from "bun:test";
import type {
  Approval,
  Device,
  Run,
  ToolCallId,
  TraceStep,
} from "@bokybot/protocol";
import { DeviceId, newId } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import {
  deviceChip,
  formatCount,
  formatDuration,
  formatUsage,
  prettyArgs,
  TracePanel,
  type TraceView,
} from "./TracePanel.tsx";

const devices: Device[] = [f.vm, f.pc, f.phone];

function panel(view: Partial<TraceView> = {}, devs: Device[] = devices) {
  const trace: TraceView = {
    runId: f.run.id,
    run: f.run,
    steps: f.traceSteps,
    ...view,
  };
  return renderToStaticMarkup(
    <TracePanel trace={trace} devices={devs} onClose={() => {}} />,
  );
}

/** A step of `kind` with the fixture's ids, so tests only spell out what they check. */
function step(index: number, extra: Record<string, unknown>): TraceStep {
  const base = {
    id: f.ids.step(10 + index),
    userId: f.ids.owner,
    runId: f.ids.run,
    conversationId: f.ids.conversation,
    index,
    startedAt: f.run.startedAt,
  };
  return { ...base, ...extra } as TraceStep;
}

const longOutput = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n");

describe("TracePanel", () => {
  test("the steps are listed in index order, whatever order they arrive in", () => {
    const shuffled = [...f.traceSteps].reverse();
    const markup = panel({ steps: shuffled });
    const at = (text: string) => markup.indexOf(text);
    expect(at("Two devices are involved")).toBeGreaterThan(-1);
    expect(at("Two devices are involved")).toBeLessThan(at("files_list"));
    expect(at("files_list")).toBeLessThan(at("notes/"));
    expect(at("notes/")).toBeLessThan(at("files_write"));
    expect(at("files_write")).toBeLessThan(at("Waiting for approval."));
  });

  test("a step on a server, desktop or phone shows the chip for its kind", () => {
    const steps = [
      step(0, {
        kind: "tool_call",
        callId: f.ids.call1,
        tool: "t",
        args: {},
        deviceId: f.vm.id,
        risk: "read",
      }),
      step(1, {
        kind: "tool_call",
        callId: f.ids.call1,
        tool: "t",
        args: {},
        deviceId: f.pc.id,
        risk: "read",
      }),
      step(2, {
        kind: "tool_call",
        callId: f.ids.call1,
        tool: "t",
        args: {},
        deviceId: f.phone.id,
        risk: "read",
      }),
    ];
    const markup = panel({ steps });
    expect(markup).toContain("☁</span>");
    expect(markup).toContain("🖥</span>");
    expect(markup).toContain("📱</span>");
    expect(markup).toContain("VM");
    expect(markup).toContain("Sarel&#x27;s PC");
  });

  test("a device the client does not know is shown as the plain word device", () => {
    expect(deviceChip(devices, "dev_unknown01")).toEqual({
      icon: undefined,
      label: "device",
    });
    expect(deviceChip(devices, undefined)).toBeUndefined();
    const markup = panel({}, []);
    expect(markup).toContain(">device<");
    expect(markup).not.toContain("🖥");
    expect(markup).not.toContain("☁");
  });

  test("a long tool output starts collapsed and can be expanded", () => {
    const steps = [
      step(0, {
        kind: "tool_result",
        callId: f.ids.call1,
        status: "ok",
        output: longOutput,
        truncated: false,
        trust: "untrusted",
      }),
    ];
    const markup = panel({ steps });
    expect(markup).toContain("<details");
    expect(markup).not.toContain("<details open");
    expect(markup).toContain("Show output (30 lines)");
    expect(markup).toContain("line 29");
  });

  test("a short tool output is shown without a fold", () => {
    expect(panel()).not.toContain("<details");
  });

  test("a tool output containing an image tag renders as literal text with no element", () => {
    const hostile = "<img src=x onerror=alert(1)>";
    const steps = [
      step(0, {
        kind: "tool_result",
        callId: f.ids.call1,
        status: "ok",
        output: hostile,
        truncated: false,
        trust: "untrusted",
      }),
    ];
    const markup = panel({ steps });
    expect(markup).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(markup).not.toContain("<img");
  });

  // U-23 deferred: no base64 is scraped out of tool text. A prompt-injected `data:`
  // URL must stay the characters it is, including in reasoning, so untrusted text
  // can never render as an image in the trace (INV-06).
  test("a data: image URL in tool output stays text, never an image element", () => {
    const steps = [
      step(0, {
        kind: "tool_result",
        callId: f.ids.call1,
        status: "ok",
        output:
          'shot.png\n<img src="data:image/png;base64,iVBORw0KGgo=">\ndata:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
        truncated: false,
        trust: "untrusted",
      }),
    ];
    const markup = panel({ steps });
    expect(markup).not.toContain("<img");
    expect(markup).toContain("data:image/png;base64");
    expect(markup).toContain("data:image/svg+xml");
  });

  test("a reasoning step holding a data: image URL stays text", () => {
    const steps = [
      step(0, {
        kind: "reasoning",
        text: "look, a picture: data:image/png;base64,iVBORw0KGgo=",
      }),
    ];
    const markup = panel({ steps });
    expect(markup).not.toContain("<img");
    expect(markup).toContain("data:image/png;base64");
  });

  test("a device name that holds markup is shown as text", () => {
    const hostile: Device = { ...f.pc, name: "<script>alert(1)</script>" };
    const steps = [
      step(0, {
        kind: "tool_call",
        callId: f.ids.call1,
        tool: "t",
        args: {},
        deviceId: f.pc.id,
        risk: "read",
      }),
    ];
    const markup = panel({ steps }, [hostile]);
    expect(markup).not.toContain("<script>");
    expect(markup).toContain("&lt;script&gt;");
  });

  test("a tool result shows its status as words, its exit code and a truncation note", () => {
    const steps = [
      step(0, {
        kind: "tool_result",
        callId: f.ids.call1,
        status: "timeout",
        output: "partial",
        truncated: true,
        exitCode: 124,
        trust: "untrusted",
      }),
    ];
    const markup = panel({ steps });
    expect(markup).toContain("Timed out");
    expect(markup).toContain("exit code 124");
    expect(markup).toContain("Output truncated.");
  });

  test("the header shows the run's status and its total tokens", () => {
    const markup = panel();
    expect(markup).toContain("Run succeeded");
    expect(markup).toContain("1,200 in · 180 out tokens");
  });

  test("a run that has not arrived yet says so instead of showing numbers", () => {
    const markup = panel({ run: undefined, steps: [] });
    expect(markup).toContain("Run details have not arrived yet.");
    expect(markup).toContain("No steps recorded for this run.");
  });

  test("the panel is a labelled dialog with a close control", () => {
    const markup = panel();
    expect(markup).toContain('role="dialog"');
    expect(markup).toContain('aria-modal="true"');
    expect(markup).toContain(">Close</button>");
  });
});

describe("trace formatting", () => {
  test("a step's duration is shown in milliseconds below a second and seconds above", () => {
    expect(formatDuration(1000, 1350)).toBe("350 ms");
    expect(formatDuration(1000, 2200)).toBe("1.2 s");
    expect(formatDuration(0, 125_000)).toBe("2 min 5 s");
  });

  test("a step that has not ended has no duration to show", () => {
    expect(formatDuration(1000, undefined)).toBeUndefined();
    expect(formatDuration(2000, 1000)).toBeUndefined();
  });

  test("token counts are grouped by thousands the same way on every machine", () => {
    expect(formatCount(1200)).toBe("1,200");
    expect(formatCount(999)).toBe("999");
    expect(formatCount(1_234_567)).toBe("1,234,567");
  });

  test("a run without usage has no token line", () => {
    const noUsage: Run = { ...f.run, usage: undefined } as Run;
    expect(formatUsage(noUsage)).toBeUndefined();
    expect(formatUsage(undefined)).toBeUndefined();
  });

  test("tool arguments are pretty-printed as JSON text", () => {
    expect(prettyArgs({ path: "~" })).toBe('{\n  "path": "~"\n}');
    expect(prettyArgs({})).toBe("{}");
  });

  test("a device id matches the device whose id it is", () => {
    expect(deviceChip(devices, DeviceId.parse("dev_vm000001"))?.label).toBe(
      "VM",
    );
  });
});

describe("TracePanel attachments (U-23)", () => {
  test("a tool result's image renders inline, fetched by id, while its text stays text", () => {
    const markup = panel({
      steps: [
        step(0, {
          kind: "tool_result",
          callId: f.ids.call1,
          status: "ok",
          // A prompt-injected data URL in the output must not become an image source.
          output: "data:image/png;base64,PRETEND",
          truncated: false,
          trust: "untrusted",
          source: "browser",
          attachments: [f.attachment],
          endedAt: f.run.startedAt + 1,
        }),
      ],
    });
    expect(markup).toContain(`src="/api/attachments/${f.attachment.id}"`);
    expect(markup).toContain(`alt="${f.attachment.name}"`);
    // Exactly one image: the typed attachment, never the data URL in the text.
    expect(markup.match(/<img/g)).toHaveLength(1);
    expect(markup).toContain("data:image/png;base64,PRETEND");
  });
});

describe("OB-24: a decided approval shows on its call in the trace", () => {
  const render = (approvals: Approval[]) =>
    renderToStaticMarkup(
      <TracePanel
        trace={{ runId: f.run.id, run: f.run, steps: f.traceSteps }}
        devices={devices}
        onClose={() => {}}
        approvals={approvals}
      />,
    );

  test("the outcome sits on the step whose call it decided, and a pending one shows nothing", () => {
    const approved = render([
      { ...f.approval, status: "approved", decidedBy: f.owner.id },
    ]);
    expect(approved.match(/Approved\./g)).toHaveLength(1);
    // On the call's own step: after its tool name, before the step that follows it.
    const at = approved.indexOf("Approved.");
    const own = approved.lastIndexOf("<article", at);
    expect(approved.slice(own, at)).toContain("files_write");
    expect(approved.indexOf("</article>", own)).toBeGreaterThan(at);
    expect(render([f.approval])).not.toContain("Approved.");
    const denied = render([
      { ...f.approval, status: "denied", decidedBy: f.owner.id },
    ]);
    expect(denied).toContain("Denied.");
  });

  test("an approval of another call is not pinned to this run's steps", () => {
    const html = render([
      {
        ...f.approval,
        status: "approved",
        callId: newId("toolCall") as ToolCallId,
      },
    ]);
    expect(html).not.toContain("Approved.");
  });
});

describe("TracePanel upstream model transparency", () => {
  test("renders answering brain, resolved model, alias origin, and mismatch banner in header", () => {
    const provider = {
      id: f.provider.id,
      name: "OpenRouter",
    };
    const aliasRun: Run = {
      ...f.run,
      brain: {
        kind: "api",
        providerId: f.provider.id,
        model: "openrouter/auto",
      },
      model: { providerId: f.provider.id, model: "openrouter/auto" },
      resolvedModel: "anthropic/claude-sonnet-5-6",
      reasoningEffort: "high",
    };
    const aliasMarkup = renderToStaticMarkup(
      <TracePanel
        trace={{ runId: aliasRun.id, run: aliasRun, steps: [] }}
        devices={devices}
        providers={[provider]}
        onClose={() => {}}
      />,
    );
    expect(aliasMarkup).toContain('data-testid="trace-model-meta"');
    expect(aliasMarkup).toContain(
      "anthropic/claude-sonnet-5-6:high (via openrouter/auto) · OpenRouter API",
    );
    expect(aliasMarkup).not.toContain('data-testid="trace-model-mismatch"');

    const mismatchRun: Run = {
      ...f.run,
      brain: {
        kind: "harness",
        runtimeId: "antigravity",
        accountId: "default",
        model: "gemini-4-neon",
        reasoning: "high",
      },
      reasoningEffort: "high",
      resolvedModel: "gemini-helium",
      modelMismatch: true,
    };
    const mismatchMarkup = renderToStaticMarkup(
      <TracePanel
        trace={{ runId: mismatchRun.id, run: mismatchRun, steps: [] }}
        devices={devices}
        onClose={() => {}}
      />,
    );
    expect(mismatchMarkup).toContain('data-testid="trace-model-meta"');
    expect(mismatchMarkup).toContain(
      "Antigravity · gemini-helium:high · Antigravity sub",
    );
    expect(mismatchMarkup).toContain('data-testid="trace-model-mismatch"');
    expect(mismatchMarkup).toContain(
      "Requested gemini-4-neon · Answered gemini-helium",
    );
  });
});
