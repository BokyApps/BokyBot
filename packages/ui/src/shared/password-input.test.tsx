import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { PasswordInput } from "./PasswordInput.tsx";

withDom();
afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
});

describe("PasswordInput", () => {
  test("toggles between masked and revealed text with accessible labels and aria-pressed", async () => {
    const view = rtl.render(
      <form>
        <label htmlFor="pw">Password</label>
        <PasswordInput
          id="pw"
          name="password"
          autoComplete="current-password"
          defaultValue="maple-river-cloud"
        />
      </form>,
    );
    const q = rtl.within(view.container);
    const input = q.getByLabelText("Password") as HTMLInputElement;
    const toggle = q.getByRole("button", {
      name: "Show password",
    }) as HTMLButtonElement;

    expect(input.type).toBe("password");
    expect(input.autocomplete).toBe("current-password");
    expect(toggle.type).toBe("button");
    expect(toggle.getAttribute("aria-pressed")).toBe("false");

    await rtl.act(async () => {
      rtl.fireEvent.click(toggle);
    });
    expect(input.type).toBe("text");
    expect(input.value).toBe("maple-river-cloud");
    expect(toggle.getAttribute("aria-label")).toBe("Hide password");
    expect(toggle.getAttribute("aria-pressed")).toBe("true");

    await rtl.act(async () => {
      rtl.fireEvent.click(toggle);
    });
    expect(input.type).toBe("password");
    expect(toggle.getAttribute("aria-label")).toBe("Show password");
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
  });

  test("hides password again on native form reset and never intercepts form submission", async () => {
    let submitted = 0;
    const view = rtl.render(
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submitted++;
        }}
      >
        <label htmlFor="pw">Password</label>
        <PasswordInput id="pw" autoComplete="current-password" />
        <button type="submit">Sign in</button>
      </form>,
    );
    const q = rtl.within(view.container);
    const form = view.container.querySelector("form") as HTMLFormElement;
    const input = q.getByLabelText("Password") as HTMLInputElement;
    const toggle = q.getByRole("button", {
      name: "Show password",
    }) as HTMLButtonElement;

    expect(toggle.type).toBe("button");
    await rtl.act(async () => {
      rtl.fireEvent.click(toggle);
    });
    expect(input.type).toBe("text");
    expect(submitted).toBe(0);

    await rtl.act(async () => {
      form.reset();
    });
    expect(input.type).toBe("password");
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(toggle.getAttribute("aria-label")).toBe("Show password");

    await rtl.act(async () => {
      rtl.fireEvent.submit(form);
    });
    expect(submitted).toBe(1);
  });
});
