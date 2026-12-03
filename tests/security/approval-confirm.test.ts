/**
 * SEC-30 (T3.09): a destructive approval is only sent after the person confirmed it's them.
 *
 * The app is the last line before a destructive call runs on the owner's machine, and the
 * threat is a phone that is lost but unlocked: the approval card is on the lock screen and
 * one thumb on "Approve" is enough to run `rm -rf ~`. The abuse cases here are the ones a
 * hostile party would want:
 *
 * - the decision goes out without the person's confirmation — including when the app has
 *   no way to ask (no session), which must fail closed rather than approve;
 * - a second way to answer an approval (the project board) is a way around the question,
 *   so every place that sends a decision asks the rule;
 * - the app grows a second copy of the rule, which then drifts from the first.
 *
 * The rule itself is in the client package, which is public, and is checked here as code
 * rather than as prose. The app comes from the UI package: it is private and has no
 * exports map, so a relative import is the only way in (as `review-skip.test.ts` does for
 * the Hub). The app's own suite has the rest of the matrix
 * (`packages/ui/src/approval-confirm.test.tsx`).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { needsUserConfirmation } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type { Approval } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { renderAppWithApproval } from "../../packages/ui/testing/app-fixture.tsx";

withDom();
afterEach(async () => {
  rtl.cleanup();
  // React schedules its work on a macrotask: let it settle before the DOM is taken away,
  // or a pending callback finds no `window` and the file ends with an unhandled error.
  await new Promise((resolve) => setTimeout(resolve, 0));
});

const UI = join(import.meta.dir, "..", "..", "packages", "ui", "src");

/**
 * The app's shipped source, file by file (the tests are not shipped). RF-16/RF-17 moved the
 * big containers into feature folders (`src/chat/`, `src/shell/`), so the walk goes through
 * the whole tree: a decision moved into a folder is still a decision this guard must see.
 */
function sources(): { file: string; source: string }[] {
  const out: { file: string; source: string }[] = [];
  const walk = (dir: string, prefix: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        walk(join(dir, entry.name), `${prefix}${entry.name}/`);
        continue;
      }
      if (
        !(entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) ||
        entry.name.includes(".test.")
      )
        continue;
      out.push({
        file: `${prefix}${entry.name}`,
        source: readFileSync(join(dir, entry.name), "utf8"),
      });
    }
  };
  walk(UI, "");
  return out;
}

/**
 * The code of a file without its imports: an import names the rule, it does not ask it, so
 * a check that only exists in the import block must not pass for a check in the code.
 */
function body(source: string): string {
  return source
    .split("\n")
    .filter((line) => !/^\s*(import\b|\})\s*from\b/.test(line))
    .join("\n");
}

const approval = (over: Partial<Approval> = {}): Approval => ({
  ...f.approval,
  ...over,
});

describe("the rule that decides what needs the question", () => {
  test("approving a destructive call needs the person to confirm it's them", () => {
    expect(
      needsUserConfirmation(approval({ risk: "destructive" }), "approve"),
    ).toBe(true);
  });

  test("a denial never needs it: refusing must always be possible", () => {
    for (const risk of ["read", "write", "exec", "destructive"] as const) {
      expect(needsUserConfirmation(approval({ risk }), "deny")).toBe(false);
    }
  });

  test("the other risks are decided with one click, as before", () => {
    for (const risk of ["read", "write", "exec"] as const) {
      expect(needsUserConfirmation(approval({ risk }), "approve")).toBe(false);
    }
  });
});

describe("every way the app answers an approval", () => {
  /** The files that send a decision, and how many times each sends one. */
  function senders(): { file: string; sends: number }[] {
    const found: { file: string; sends: number }[] = [];
    for (const { file, source } of sources()) {
      const code = body(source);
      const sends = code.split("approvalRespond(").length - 1;
      if (sends > 0) found.push({ file, sends });
    }
    return found;
  }

  test("there are exactly two: the chat and the project board", () => {
    // A third way to answer an approval is a third way around the question.
    // RF-17 moved the chat's container out of App.tsx into src/shell/ChatTab.tsx; the
    // guard walks the whole tree, so the move changes only where the decision lives.
    expect(
      senders()
        .map((s) => s.file)
        .sort(),
    ).toEqual(["projects/ProjectControls.tsx", "shell/ChatTab.tsx"]);
  });

  test("each of them asks the question", () => {
    // Every file that sends a decision asks the rule, and asks it at least as often as it
    // sends: a file that answers an approval without the rule is one the question misses.
    for (const { file, source } of sources()) {
      const code = body(source);
      const sends = code.split("approvalRespond(").length - 1;
      if (sends === 0) continue;
      const asks = code.split("needsUserConfirmation(").length - 1;
      expect(`${file} asks for every decision it sends: ${asks >= sends}`).toBe(
        `${file} asks for every decision it sends: true`,
      );
    }
  });

  test("the app has one rule: it does not decide the risk itself", () => {
    // A second copy of the rule in the UI could drift from the first (a risk added here
    // and forgotten there), so the UI may only ask the rule the client package holds.
    for (const { file, source } of sources()) {
      const own = /\b(function|const) needsUserConfirmation\b/.test(
        body(source),
      );
      expect(`${file} has no second rule: ${!own}`).toBe(
        `${file} has no second rule: true`,
      );
    }
  });

  test("the card says on its face that it will ask", () => {
    // The person is told before they press the button, not after.
    const card = sources().find((s) => s.file.endsWith("ApprovalCard.tsx"));
    expect(card?.source).toContain("needsUserConfirmation(");
    expect(card?.source).toContain("confirm it");
  });
});

describe("a lost phone that is unlocked", () => {
  test("the decision does not go out until the person confirmed it's them", async () => {
    const { view, sent } = renderAppWithApproval({
      approval: approval({
        risk: "destructive",
        summary: "Delete `~/important`",
      }),
    });

    rtl.fireEvent.click(
      rtl.within(view.container).getByRole("button", { name: "Approve" }),
    );

    // One thumb on the lock screen: the decision is still waiting for the person.
    expect(sent).toEqual([]);
    expect(view.container.textContent ?? "").toContain("Confirm it's you");
  });

  test("and it does not go out when the app cannot ask at all", async () => {
    const { view, sent } = renderAppWithApproval({
      approval: approval({ risk: "destructive" }),
      signedIn: false,
    });

    rtl.fireEvent.click(
      rtl.within(view.container).getByRole("button", { name: "Approve" }),
    );

    await rtl.waitFor(() =>
      expect(view.container.textContent ?? "").toContain(
        "This app can't confirm it's you",
      ),
    );
    expect(sent).toEqual([]);
  });
});
