import { afterEach, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { useState } from "react";
import { Reauth } from "./AccountPanel.tsx";
import { authApi } from "./auth-api";

withDom();
afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
});

const api = authApi({
  fetch: async () => new Response("{}", { status: 200 }),
});

function Prompt({
  done,
  onAttempt = () => {},
}: {
  done: (ok: boolean) => void | Promise<void>;
  onAttempt?: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        onClick={() => {
          onAttempt();
          setOpen(true);
        }}
      >
        Change setting
      </button>
      {open ? (
        <Reauth
          api={api}
          totp={false}
          onDone={async (ok) => {
            setOpen(false);
            await done(ok);
          }}
        />
      ) : null}
    </>
  );
}

test("the step-up prompt is a labelled modal dialog", () => {
  const view = rtl.render(<Prompt done={() => {}} />);
  const q = rtl.within(view.container);
  rtl.fireEvent.click(q.getByRole("button", { name: "Change setting" }));

  const dialog = q.getByRole("dialog", { name: "Confirm it's you" });
  expect(dialog.getAttribute("aria-modal")).toBe("true");
});

test("Escape cancels the prompt and returns focus to its trigger", async () => {
  let accepted: boolean | undefined;
  const view = rtl.render(
    <Prompt
      done={(ok) => {
        accepted = ok;
      }}
    />,
  );

  const q = rtl.within(view.container);
  const trigger = q.getByRole("button", { name: "Change setting" });
  trigger.focus();
  rtl.fireEvent.click(trigger);
  const dialog = q.getByRole("dialog", { name: "Confirm it's you" });
  await rtl.act(async () => {
    rtl.fireEvent.keyDown(dialog, { key: "Escape" });
  });

  expect(accepted).toBe(false);
  expect(q.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(trigger);
});

test("confirming the prompt retries the action that requested step-up", async () => {
  let attempts = 0;
  const view = rtl.render(
    <Prompt
      onAttempt={() => attempts++}
      done={async (ok) => {
        if (ok) attempts++;
      }}
    />,
  );
  const q = rtl.within(view.container);
  rtl.fireEvent.click(q.getByRole("button", { name: "Change setting" }));
  rtl.fireEvent.change(q.getByLabelText("Password"), {
    target: { value: "correct horse battery staple" },
  });

  await rtl.act(async () => {
    rtl.fireEvent.click(q.getByRole("button", { name: "Confirm" }));
  });

  expect(attempts).toBe(2);
  expect(q.queryByRole("dialog")).toBeNull();
});

test("a sign-in that answers after Escape or Cancel never retries the cancelled action (Sol, OB-U2)", async () => {
  for (const close of ["escape", "cancel"] as const) {
    let answer: (r: Response) => void = () => {};
    const slow = authApi({
      fetch: () =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        }),
    });
    const calls: boolean[] = [];
    const view = rtl.render(
      <Reauth api={slow} totp={false} onDone={(ok) => void calls.push(ok)} />,
    );
    const q = rtl.within(view.container);
    rtl.fireEvent.change(q.getByLabelText("Password"), {
      target: { value: "pw" },
    });
    await rtl.act(async () => {
      rtl.fireEvent.submit(
        q.getByLabelText("Password").closest("form") as HTMLFormElement,
      );
    });
    await rtl.act(async () => {
      if (close === "escape")
        rtl.fireEvent.keyDown(q.getByRole("dialog"), { key: "Escape" });
      else rtl.fireEvent.click(q.getByRole("button", { name: "Cancel" }));
    });
    // The Hub accepts the password only now, after the owner walked away.
    await rtl.act(async () => {
      answer(new Response("{}", { status: 200 }));
      await Bun.sleep(10);
    });
    expect(calls).toEqual([false]);
    view.unmount();
  }
});
