/**
 * U-36: the Start project card, clicked through in a DOM (happy-dom). The properties are
 * the ones TASKS.md lists: the goal as the Hub understood it, Start and Cancel, and a link
 * to the project once started — with nothing spent until Start, and the model's goal kept
 * as untrusted text.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type { DeviceId } from "@bokybot/protocol";
import { ErrorCode } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import {
  offerOutcome,
  PROJECT_GOAL_MAX,
  type ProjectOfferView,
  projectHref,
  StartProjectCard,
  type StartProjectCardProps,
  startProjectErrorText,
} from "./StartProjectCard.tsx";

withDom();
afterEach(() => rtl.cleanup());

const offer = (over: Partial<ProjectOfferView> = {}): ProjectOfferView => ({
  id: "pfo_abc12345",
  goal: "let's make a Todoist clone",
  status: "pending",
  ...over,
});

function render(
  o: ProjectOfferView,
  props: Partial<StartProjectCardProps> = {},
) {
  const started: string[] = [];
  const cancelled: string[] = [];
  const opened: string[] = [];
  const view = rtl.render(
    <StartProjectCard
      offer={o}
      onStart={(x) => {
        started.push(x.id);
      }}
      onCancel={(x) => {
        cancelled.push(x.id);
      }}
      onOpenProject={(id) => opened.push(id)}
      {...props}
    />,
  );
  const q = rtl.within(view.container);
  const press = (name: string | RegExp) =>
    rtl.fireEvent.click(q.getByRole("button", { name }));
  return { view, q, press, started, cancelled, opened };
}

describe("U-36: the offer", () => {
  test("shows the goal as understood, its own heading, and the spend warning", () => {
    const { view } = render(offer());
    const text = view.container.textContent ?? "";
    expect(text).toContain("Start a project?");
    expect(text).toContain("The goal I understood:");
    expect(text).toContain("let's make a Todoist clone");
    expect(text).toContain("Nothing runs until you tap Start.");
  });

  test("nothing is started until Start is pressed", () => {
    const { started, cancelled } = render(offer());
    expect(started).toEqual([]);
    expect(cancelled).toEqual([]);
  });

  test("Start and Cancel call back once, with the offer", () => {
    const a = render(offer());
    a.press("Start");
    expect(a.started).toEqual([offer().id]);
    a.view.unmount();
    const b = render(offer());
    b.press("Cancel");
    expect(b.cancelled).toEqual([offer().id]);
  });

  test("a double-tap on Start, before the container re-renders, creates one project", () => {
    // The container sets `busy` only after an await, so nothing re-renders between taps.
    const { press, started, cancelled } = render(offer());
    press("Start");
    press("Start");
    press("Cancel");
    expect(started).toEqual([offer().id]);
    expect(cancelled).toEqual([]);
  });

  test("after a failed Start the user can try again, once per tap", async () => {
    const started: string[] = [];
    const props = {
      onStart: async (x: ProjectOfferView) => {
        started.push(x.id);
      },
    };
    const { view, q } = render(offer(), props);
    const start = () =>
      rtl.fireEvent.click(q.getByRole("button", { name: "Start" }));
    start();
    view.rerender(<StartProjectCard offer={offer()} busy {...props} />);
    await Promise.resolve();
    view.rerender(
      <StartProjectCard offer={offer()} error="Try again." {...props} />,
    );
    start();
    start();
    expect(started).toEqual([offer().id, offer().id]);
  });

  test("Start never sticks: two failures with the same error and no busy still let a third tap through", async () => {
    // A container that never sets `busy` and repeats one error sentence gives the card no
    // re-render to release on, so the latch must release when the action settles.
    const error = startProjectErrorText(new Error("boom"));
    let release = () => {};
    const started: string[] = [];
    const props = {
      error,
      onStart: (x: ProjectOfferView) => {
        started.push(x.id);
        return new Promise<void>((resolve) => {
          release = resolve;
        });
      },
    };
    const { view, q } = render(offer(), props);
    const start = () =>
      rtl.fireEvent.click(q.getByRole("button", { name: "Start" }));
    for (let attempt = 1; attempt <= 3; attempt++) {
      start();
      start(); // still in flight: the double-tap guard holds
      expect(started).toHaveLength(attempt);
      release();
      await Promise.resolve();
      await Promise.resolve();
      view.rerender(<StartProjectCard offer={offer()} {...props} />);
    }
    expect(started).toEqual([offer().id, offer().id, offer().id]);
  });

  test("while busy, neither button fires and both wait", () => {
    const { q, started, cancelled } = render(offer(), { busy: true });
    for (const name of ["Start", "Cancel"]) {
      expect(
        (q.getByRole("button", { name }) as HTMLButtonElement).disabled,
      ).toBe(true);
    }
    expect(started).toEqual([]);
    expect(cancelled).toEqual([]);
    expect(q.getByRole("status").textContent).toContain("Starting");
  });

  test("the goal stays text: markup is not parsed and hidden characters show", () => {
    const { view } = render(
      offer({ goal: '<img src=x onerror="alert(1)"> make it\u2060now' }),
    );
    expect(view.container.querySelector("img")).toBeNull();
    expect(view.container.textContent).toContain("<img src=x");
    expect(view.container.textContent).toContain("make it\\u{2060}now");
  });

  test("the card's own labels keep their order whatever direction the goal is in", () => {
    // A goal that opens with an RTL letter (or a bidi control, which
    // `visible()` escapes) must not set the card's direction: the heading, the label and
    // the buttons are fixed strings, and a reading order they do not choose would let a
    // steered goal present Cancel as Start.
    for (const goal of [
      "العربية: let's build a site",
      "עברית make it now",
      "\u202Ereversed a project",
    ]) {
      const { q } = render(offer({ goal }));
      const card = q.getByRole("region", { name: "Start a project" });
      expect(card.querySelectorAll("[dir]")).toHaveLength(0);
      const lines = [...card.children].map((n) => n.textContent ?? "");
      expect(lines[1]).toContain("The goal I understood:");
      expect(lines[2]).toContain(goal.replace("\u202E", "\\u{202e}"));
      // The two buttons, in the order the card put them, and both clickable.
      const buttons = [...card.querySelectorAll("button")];
      expect(buttons.map((b) => b.textContent)).toEqual(["Cancel", "Start"]);
    }
  });

  test("the goal cap the card exposes is P-11's", () => {
    expect(PROJECT_GOAL_MAX).toBe(2000);
  });

  test("an error is a fixed sentence, never the Hub's message", () => {
    const leak = { code: -32603, message: `bad offer ${offer().goal}` };
    expect(startProjectErrorText(leak)).not.toContain(offer().goal);
  });

  test("no dev team or sandbox (InvalidParams) says what to set up, not 'try again'", () => {
    const text = startProjectErrorText({
      code: ErrorCode.InvalidParams,
      message: "no dev team",
    });
    expect(text).toBe("Set up your dev team in Settings → Project Mode first.");
    expect(text).not.toContain("no dev team");
  });

  test("a refused caller is told so; anything else, including codes project.create never sends, is a retry", () => {
    for (const code of [ErrorCode.Forbidden, ErrorCode.Unauthenticated]) {
      expect(startProjectErrorText({ code })).toBe(
        "You cannot start this project.",
      );
    }
    for (const code of [ErrorCode.NotFound, ErrorCode.Conflict, -32603]) {
      expect(startProjectErrorText({ code })).toBe(
        "That didn't go through. Try again.",
      );
    }
  });

  test("a missing or non-object error fails closed to the retry sentence", () => {
    for (const error of [null, undefined, "boom", 42]) {
      expect(startProjectErrorText(error)).toBe(
        "That didn't go through. Try again.",
      );
    }
  });
});

describe("U-36: where the sandbox runs", () => {
  test("the Hub's own machine is the default, and the owner can pick a device", () => {
    const picked: (DeviceId | undefined)[] = [];
    const { view, q } = render(offer(), {
      devices: [f.pc],
      onPickDevice: (_o, id) => picked.push(id),
    });
    expect(view.container.textContent).toContain(
      "The sandbox runs on the Hub's own machine.",
    );
    const select = q.getByLabelText("Run it on") as HTMLSelectElement;
    expect(select.value).toBe("");
    rtl.fireEvent.change(select, { target: { value: f.pc.id } });
    expect(picked).toEqual([f.pc.id]);
  });

  test("a picked device is named, as text", () => {
    const { view } = render(offer({ deviceId: f.pc.id }), { devices: [f.pc] });
    expect(view.container.textContent).toContain(
      "The sandbox runs on Sarel's PC.",
    );
    expect(view.container.querySelector("img")).toBeNull();
  });

  test("a device that is gone falls back to the Hub's own machine", () => {
    // The device was revoked while the offer waited: it is not offered, so the card
    // says the Hub's machine rather than naming a device that is not there.
    const { view } = render(offer({ deviceId: f.pc.id }), { devices: [] });
    expect(view.container.textContent).toContain(
      "The sandbox runs on the Hub's own machine.",
    );
  });
});

describe("U-36: after Start, Cancel or expiry", () => {
  test("a started offer opens the project, and the link is a button", () => {
    const { q, opened } = render(
      offer({ status: "started", projectId: "prj_xyz98765" }),
    );
    // A button, not an anchor with an `href` — nothing here can be
    // middle-clicked into navigating to a hash this SPA does not serve.
    const btn = q.getByRole("button", {
      name: "Open project",
    }) as HTMLButtonElement;
    rtl.fireEvent.click(btn);
    expect(opened).toEqual(["prj_xyz98765"]);
  });

  test("with no handler the same link falls back to a real anchor", () => {
    const { q } = render(
      offer({ status: "started", projectId: "prj_xyz98765" }),
      {
        onOpenProject: undefined,
      },
    );
    const link = q.getByRole("link", {
      name: "Open project",
    }) as HTMLAnchorElement;
    expect(link.getAttribute("href")).toBe(projectHref("prj_xyz98765"));
    expect(q.queryByRole("button", { name: "Open project" })).toBeNull();
  });

  test("a started offer with no known project shows no link (fails closed)", () => {
    const { view, q } = render(offer({ status: "started" }));
    expect(view.container.textContent).toContain(offerOutcome("started"));
    expect(q.queryByRole("link")).toBeNull();
  });

  test("cancelled and expired offers show their outcome and no buttons", () => {
    for (const status of ["cancelled", "expired"] as const) {
      const { view, q } = render(offer({ status }));
      expect(view.container.textContent).toContain(offerOutcome(status));
      expect(q.queryByRole("button")).toBeNull();
      expect(q.queryByRole("link")).toBeNull();
      view.unmount();
    }
  });

  test("the link's href encodes the id", () => {
    expect(projectHref("prj_a/b")).toBe("#project/prj_a%2Fb");
  });
});
