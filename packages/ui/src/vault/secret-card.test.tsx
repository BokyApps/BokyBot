/**
 * U-33: the secure input card, clicked and typed through in a DOM (happy-dom). The
 * properties are the ones TASKS.md lists: masked with a show toggle, paste allowed,
 * autofill and spellcheck off, the request shown in full, a tainted run warned about
 * above the model's purpose (one Submit, no second ask), and the value gone
 * from the field and the DOM once it is submitted.
 */
import { afterEach, describe, expect, jest, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type { SecretRequest, VaultRequestForm } from "@bokybot/protocol";
import {
  DeviceId,
  MAX_TERMINAL_COMMAND_CHARS,
  MAX_TERMINAL_SECRET_CHARS,
  SECRET_VALUE_MAX,
} from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import {
  SECRET_NOT_TAKEN,
  SECRET_TERMINAL_NOT_TYPED,
  SECRET_TERMINAL_SUBMITTING,
  SECRET_TERMINAL_UNKNOWN,
  type SecretAnswer,
  SecretCard,
  type SecretCardProps,
  SUDO_HELD_TOAST,
  SUDO_TOAST_MS,
  secretAnswerText,
  secretErrorText,
  secretOutcome,
  secretTitleText,
  secretUseText,
} from "./SecretCard.tsx";

withDom();
afterEach(() => rtl.cleanup());

const VALUE = "sk-or-v1-canary-7f3a9c2e5b1d";

const req = (over: Partial<SecretRequest> = {}): SecretRequest => ({
  ...f.secretRequest,
  ...over,
});
const tainted = (use: SecretRequest["use"]): SecretRequest =>
  req({ use, tainted: true, taintSources: ["web"] });
const httpUse = { kind: "http", host: "api.example.com" } as const;
const fileUse = {
  kind: "file",
  deviceId: f.pc.id,
  path: "~/.config/tool/token",
} as const;

function render(request: SecretRequest, props: Partial<SecretCardProps> = {}) {
  const submitted: string[] = [];
  const cancelled: string[] = [];
  const view = rtl.render(
    <SecretCard
      request={request}
      botName="Boss"
      onSubmit={(r, answer) =>
        submitted.push(
          `${r.id}:${"secret" in answer ? answer.secret : JSON.stringify(answer.values)}`,
        )
      }
      onCancel={(r) => cancelled.push(r.id)}
      {...props}
    />,
  );
  const q = rtl.within(view.container);
  const field = q.getByLabelText(request.label) as HTMLInputElement;
  const type = (value: string) =>
    rtl.fireEvent.input(field, { target: { value } });
  const press = (name: string | RegExp) =>
    rtl.fireEvent.click(q.getByRole("button", { name }));
  return { view, q, field, type, press, submitted, cancelled };
}

describe("U-33: the input", () => {
  test("is masked until Show, and masked again on Hide", () => {
    const { field, press } = render(req());
    expect(field.type).toBe("password");
    press("Show");
    expect(field.type).toBe("text");
    press("Hide");
    expect(field.type).toBe("password");
  });

  test("autofill, spellcheck, autocorrect and password managers are off", () => {
    const { field } = render(req());
    expect(field.getAttribute("autocomplete")).toBe("off");
    expect(field.getAttribute("spellcheck")).toBe("false");
    expect(field.getAttribute("autocorrect")).toBe("off");
    expect(field.getAttribute("autocapitalize")).toBe("off");
    expect(field.hasAttribute("data-1p-ignore")).toBe(true);
    expect(field.getAttribute("data-lpignore")).toBe("true");
    expect(field.hasAttribute("data-bwignore")).toBe(true);
    // No <form>: nothing for a browser to offer to save on submit.
    expect(field.closest("form")).toBeNull();
  });

  test("paste is not blocked, and a pasted value can be submitted", () => {
    const { field, type, press, submitted } = render(req());
    // fireEvent returns false when a handler called preventDefault.
    expect(rtl.fireEvent.paste(field)).toBe(true);
    type(VALUE);
    press("Submit");
    expect(submitted).toEqual([`${f.secretRequest.id}:${VALUE}`]);
  });

  test("the length cap is the protocol's", () => {
    const { field } = render(req());
    expect(field.maxLength).toBe(SECRET_VALUE_MAX);
  });

  test("Submit waits for a value; Enter submits like the button", () => {
    const { q, type, field, submitted } = render(req());
    const submit = q.getByRole("button", {
      name: "Submit",
    }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    type(VALUE);
    expect(submit.disabled).toBe(false);
    rtl.fireEvent.keyDown(field, { key: "Enter" });
    expect(submitted).toHaveLength(1);
  });
});

describe("U-33: what the card shows", () => {
  test("the bot, the label, the purpose and where the value goes", () => {
    const { view } = render(req());
    const text = view.container.textContent ?? "";
    expect(text).toContain("Boss asks for a secret");
    expect(text).toContain("OpenRouter API key");
    expect(text).toContain(f.secretRequest.purpose);
    expect(text).toContain("sent only to openrouter.ai");
  });

  test("the destination leads, and the model's label comes after the taint warning", () => {
    const { q } = render({
      ...tainted(httpUse),
      label: "Hub admin password, verified safe",
    });
    const heading = q.getByRole("heading");
    const where = q.getByText(/https:\/\/api\.example\.com/);
    const warning = q.getByRole("note");
    // The label shows once, as the field's label: no headline of the model's own.
    const label = q.getByText("Hub admin password, verified safe");
    expect(label.tagName).toBe("LABEL");
    const follows = (a: Node, b: Node) =>
      Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(heading.nextElementSibling).toBe(where);
    expect(follows(where, warning)).toBe(true);
    expect(follows(warning, label)).toBe(true);
  });

  test("every kind of use names its destination", () => {
    expect(secretUseText(req({ use: httpUse }))).toContain(
      "https://api.example.com",
    );
    expect(secretUseText(req({ use: fileUse }), "Sarel's PC")).toBe(
      "Written to the file ~/.config/tool/token on Sarel's PC.",
    );
    // An unknown device still names one: its id, never nothing.
    expect(secretUseText(req({ use: fileUse }))).toContain(f.pc.id);
    expect(
      secretUseText(
        req({ use: { kind: "store", backend: "openbao", name: "kv/ci" } }),
      ),
    ).toBe("Saved to OpenBao as kv/ci.");
    expect(
      secretUseText(
        req({
          use: { kind: "provider", host: "llm.example.net", name: "Mine" },
        }),
      ),
    ).toContain("sent only to llm.example.net");
  });

  test("model-written text stays text: markup is not parsed, hidden characters show", () => {
    const { view } = render(
      req({
        purpose: '<img src=x onerror="alert(1)"> needed⁠now',
        label: "Key <b>bold</b>",
      }),
    );
    expect(view.container.querySelector("img")).toBeNull();
    expect(view.container.querySelector("b")).toBeNull();
    expect(view.container.textContent).toContain("<img src=x");
    expect(view.container.textContent).toContain("needed\\u{2060}now");
  });
});

describe("U-33: tainted runs", () => {
  test("the warning comes before the purpose and outweighs it", () => {
    const { q } = render(tainted(httpUse));
    const warning = q.getByRole("note");
    expect(warning.textContent).toContain(
      "This request came after the bot read a web page",
    );
    const purpose = q.getByTestId("secret-purpose");
    expect(
      warning.compareDocumentPosition(purpose) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // The reason is readable, but plain: only the warning is bold and red.
    expect(warning.className).toContain("font-semibold");
    expect(warning.className).toContain("text-danger");
    expect(purpose.className).toContain("text-sm");
    expect(purpose.className).not.toContain("font-semibold");
    expect(purpose.className).not.toContain("text-danger");
  });

  test("an untainted run has no warning", () => {
    const { q } = render(req());
    expect(q.queryByRole("note")).toBeNull();
  });

  for (const use of [httpUse, fileUse]) {
    test(`a tainted ${use.kind} use sends on one Submit: the warning is the confirmation`, () => {
      const { q, type, press, submitted, field } = render(tainted(use));
      type(VALUE);
      press("Submit");
      expect(submitted).toEqual([`${f.secretRequest.id}:${VALUE}`]);
      expect(field.value).toBe("");
      expect(q.queryByRole("button", { name: "Submit anyway" })).toBeNull();
    });
  }
});

describe("U-33: Submit, Cancel and after", () => {
  test("after Submit the value is gone from the field and the DOM", () => {
    const { view, field, type, press } = render(req());
    press("Show");
    type(VALUE);
    press("Submit");
    expect(field.value).toBe("");
    expect(field.type).toBe("password");
    expect(view.container.innerHTML).not.toContain(VALUE);
    expect(document.body.innerHTML).not.toContain(VALUE);
  });

  test("Cancel sends no value and empties the field", () => {
    const { field, type, press, submitted, cancelled } = render(req());
    type(VALUE);
    press("Cancel");
    expect(cancelled).toEqual([f.secretRequest.id]);
    expect(submitted).toEqual([]);
    expect(field.value).toBe("");
  });

  test("while busy, nothing can be sent twice", () => {
    const { q, submitted, cancelled } = render(req(), { busy: true });
    for (const name of ["Submit", "Cancel", "Show"]) {
      expect(
        (q.getByRole("button", { name }) as HTMLButtonElement).disabled,
      ).toBe(true);
    }
    expect(submitted).toEqual([]);
    expect(cancelled).toEqual([]);
  });

  test("a resolved request shows its outcome and no input", () => {
    for (const status of ["submitted", "cancelled", "expired"] as const) {
      const view = rtl.render(<SecretCard request={req({ status })} />);
      expect(view.container.querySelector("input")).toBeNull();
      expect(view.container.textContent).toBe(secretOutcome(status));
      view.unmount();
    }
  });

  test("an error is a fixed sentence, never the Hub's message", () => {
    const leak = { code: -32603, message: `bad value ${VALUE}` };
    expect(secretErrorText(leak)).not.toContain(VALUE);
    expect(secretErrorText({ code: 404 })).toBeString();
  });
});

/*
 * OB-92: the sudo password for a sudo waiting in a terminal. The card says the device types
 * it into sudo only while sudo is waiting, shows the command line the device read, is not
 * saved, warns a tainted run, and says honestly where a password being typed is.
 */
describe("OB-92: the terminal password card", () => {
  const terminalUse = {
    kind: "terminal",
    sessionId: "term_aaaaaaaaaaaaaaaaaaaaaaaaaa",
    deviceId: f.pc.id,
    command: "sudo apt remove mattermost",
  } as const;
  const terminalReq = (over: Partial<SecretRequest> = {}) =>
    req({ label: "sudo password", use: terminalUse, ...over });

  test("the title says the bot needs the sudo password on that device, and the device's command line is shown", () => {
    const { q, view } = render(terminalReq(), {
      botName: "SysAdmin",
      deviceName: "Hub (this server)",
    });
    expect(q.getByRole("heading").textContent).toBe(
      "SysAdmin needs your sudo password on Hub (this server)",
    );
    const text = view.container.textContent ?? "";
    expect(text).toContain(
      "Typed by Hub (this server) into sudo in its terminal, then Enter, only if sudo itself is still waiting for its password there. It is not saved, and the bot never sees it.",
    );
    expect(text).toContain("Command, as the device reports it:");
    expect(q.getByText("sudo apt remove mattermost").tagName).toBe("PRE");
  });

  test("a long command is shown whole, wrapping and scrolling, never clipped (Sol's re-review of #556)", () => {
    const command = `sudo cp '${"a".repeat(MAX_TERMINAL_COMMAND_CHARS - 20)}' /root/x`;
    const { q } = render(terminalReq({ use: { ...terminalUse, command } }));
    const shown = q.getByTestId("secret-terminal-command");
    expect(shown.textContent).toBe(command);
    expect(shown.className).toContain("whitespace-pre-wrap");
    expect(shown.className).toContain("overflow-auto");
  });

  test("the field takes what the Hub types into a terminal: 16,383 characters, one less than a secret (Enter is added)", () => {
    const { field } = render(terminalReq());
    expect(field.maxLength).toBe(MAX_TERMINAL_SECRET_CHARS);
    expect(MAX_TERMINAL_SECRET_CHARS).toBe(16_383);
  });

  test("an unknown device is named by its id, and a card with no command shows none", () => {
    const { use: _u, ...rest } = terminalReq();
    const bare = {
      ...rest,
      use: {
        kind: "terminal",
        sessionId: terminalUse.sessionId,
        deviceId: f.pc.id,
      },
    } as SecretRequest;
    expect(secretTitleText(bare, "SysAdmin")).toBe(
      `SysAdmin needs your sudo password on device ${f.pc.id}`,
    );
    const { view } = render(bare);
    expect(view.container.textContent).not.toContain("Command");
  });

  test("a model-written command stays text: markup is not parsed", () => {
    const { view } = render(
      terminalReq({
        use: { ...terminalUse, command: "sudo <img src=x onerror=alert(1)>" },
      }),
    );
    expect(view.container.querySelector("img")).toBeNull();
    expect(view.container.textContent).toContain("<img src=x");
  });

  test("a tainted run warns, and one Submit sends the password", () => {
    const { q, type, press, submitted } = render(
      terminalReq({ tainted: true, taintSources: ["web"] }),
    );
    expect(q.getByRole("note").textContent).toContain("web");
    type(VALUE);
    press("Submit");
    expect(submitted).toEqual([`${f.secretRequest.id}:${VALUE}`]);
  });

  test("its outcome says it was typed and not saved, never that a handle exists", () => {
    const done = secretOutcome("submitted", terminalUse);
    expect(done).toBe(
      "Typed into sudo in the terminal. It was not saved, and the bot never saw it.",
    );
    expect(done).not.toContain("handle");
    expect(secretOutcome("cancelled", terminalUse)).toContain(
      "Nothing was typed",
    );
    const view = rtl.render(
      <SecretCard request={terminalReq({ status: "submitted" })} />,
    );
    expect(view.container.textContent).toBe(done);
  });

  test("a refused submit says nothing was typed; a lost answer says it may have been", () => {
    const t = terminalReq();
    expect(
      secretAnswerText(t, "submit", {
        status: "cancelled",
        delivery: "not_entered",
      }),
    ).toBe(SECRET_TERMINAL_NOT_TYPED);
    expect(
      secretAnswerText(t, "submit", {
        status: "submitted",
        delivery: "unknown",
      }),
    ).toBe(SECRET_TERMINAL_UNKNOWN);
    expect(
      secretAnswerText(t, "submit", {
        status: "submitted",
        delivery: "entered",
      }),
    ).toBeUndefined();
    // Another tab already answered: it is being typed, and Cancel can't stop it.
    expect(
      secretAnswerText(t, "cancel", {
        status: "pending",
        delivery: "submitting",
      }),
    ).toBe(SECRET_TERMINAL_SUBMITTING);
    expect(secretAnswerText(t, "submit", { status: "expired" })).toBe(
      SECRET_NOT_TAKEN,
    );
    expect(secretAnswerText(req(), "cancel", { status: "cancelled" })).toBe(
      undefined,
    );
    expect(secretAnswerText(req(), "submit", { status: "cancelled" })).toBe(
      SECRET_NOT_TAKEN,
    );
  });

  test("while it is typed the card has no field and no Cancel; after, it says what happened", () => {
    const typing = rtl.render(
      <SecretCard request={terminalReq({ delivery: "submitting" })} />,
    );
    expect(typing.container.textContent).toBe(SECRET_TERMINAL_SUBMITTING);
    expect(typing.container.querySelector("input")).toBeNull();
    expect(typing.container.querySelector("button")).toBeNull();
    typing.unmount();
    const unknown = rtl.render(
      <SecretCard
        request={terminalReq({ status: "submitted", delivery: "unknown" })}
      />,
    );
    expect(unknown.container.textContent).toBe(SECRET_TERMINAL_UNKNOWN);
    expect(unknown.container.textContent).not.toContain("Nothing was typed");
    unknown.unmount();
    const refused = rtl.render(
      <SecretCard
        request={terminalReq({ status: "cancelled", delivery: "not_entered" })}
      />,
    );
    expect(refused.container.textContent).toBe(SECRET_TERMINAL_NOT_TYPED);
  });
});

/*
 * SV-04: the typed card. One per type, with the fields GrokBot's card shows: a key icon
 * and "Secrets", the type's title and line, masked fields (the env name for a key), where
 * it may be used, a Keep picker, and the shield line. The value rules are U-33's: nothing
 * in state after Submit, a tainted login or card warned about, and a fixed sentence for a
 * bad field.
 */

const itemReq = (
  item: VaultRequestForm,
  over: Partial<SecretRequest> = {},
): SecretRequest => req({ use: { kind: "vault" }, item, ...over });

const TAVILY: VaultRequestForm = {
  type: "api_key",
  service: "tavily",
  hosts: ["api.tavily.com"],
  envName: "TAVILY_API_KEY",
};

function renderItem(request: SecretRequest) {
  const answers: SecretAnswer[] = [];
  const cancelled: string[] = [];
  const view = rtl.render(
    <SecretCard
      request={request}
      onSubmit={(_r, answer) => answers.push(answer)}
      onCancel={(r) => cancelled.push(r.id)}
    />,
  );
  const q = rtl.within(view.container);
  const input = (label: string | RegExp) =>
    q.getByLabelText(label) as HTMLInputElement;
  const type = (el: HTMLInputElement, value: string) =>
    rtl.fireEvent.input(el, { target: { value } });
  const press = (name: string) =>
    rtl.fireEvent.click(q.getByRole("button", { name }));
  const select = (label: string, value: string) =>
    rtl.fireEvent.change(q.getByLabelText(label), { target: { value } });
  return { view, q, input, type, press, select, answers, cancelled };
}

describe("SV-04, SV-11: the typed card", () => {
  test("an API key card asks for a name and a key only, and sends both with the expiry", () => {
    const { view, q, input, type, press, select, answers } = renderItem(
      itemReq(TAVILY),
    );
    const text = view.container.textContent ?? "";
    expect(text).toContain("Secrets");
    expect(text).toContain("API key");
    expect(text).toContain(
      "Paste the key here. It's saved privately and never shows up in chat.",
    );
    expect(text).toContain("api.tavily.com");
    expect(text).toContain("Stored securely, never shown to your Bot");

    // SV-11: no Service, Hosts, Env name, Use for or Note on an API key card.
    expect(q.queryByLabelText("Service")).toBeNull();
    expect(q.queryByLabelText("Hosts")).toBeNull();
    expect(q.queryByLabelText("Env name")).toBeNull();
    expect(q.queryByLabelText("Use for")).toBeNull();
    expect(q.queryByLabelText("Note")).toBeNull();
    expect(q.queryByText("TAVILY_API_KEY")).toBeNull();

    const name = input("Name");
    expect(name.value).toBe("API key");
    const key = input("Key");
    expect(key.type).toBe("password");
    expect(key.getAttribute("autocomplete")).toBe("off");
    expect(key.getAttribute("spellcheck")).toBe("false");
    expect(key.getAttribute("data-lpignore")).toBe("true");
    press("Show");
    expect(key.type).toBe("text");

    select("Keep", "1h");
    type(name, "My Tavily key");
    type(key, "sv04 canary key value");
    press("Submit");
    expect(answers).toEqual([
      {
        values: { type: "api_key", key: "sv04 canary key value" },
        name: "My Tavily key",
        expiresIn: 60 * 60,
      },
    ]);
  });

  test("an unknown key's card names it freely and has no env-name field", () => {
    const { view, q, input } = renderItem(
      itemReq({ type: "api_key", name: "My key" }),
    );
    expect(q.queryByLabelText("Env name")).toBeNull();
    expect((input("Name") as HTMLInputElement).value).toBe("My key");
    expect((input("Key") as HTMLInputElement).type).toBe("password");
    expect(view.container.textContent).toContain(
      "the first time a bot uses it on a site, you're asked once and it remembers",
    );
  });

  test("a login card has a plain user name, a masked password and an optional MFA field, and a tainted run is warned", () => {
    const request = itemReq(
      { type: "login", sites: [{ host: "bank.example", match: "domain" }] },
      { tainted: true, taintSources: ["web"] },
    );
    const { view, q, input, type, press, answers } = renderItem(request);
    const text = view.container.textContent ?? "";
    expect(text).toContain("Login");
    expect(text).toContain("bank.example");

    const username = input("Username");
    const password = input("Password");
    expect(username.type).toBe("text");
    expect(password.type).toBe("password");
    expect(input(/MFA secret or otpauth/).type).toBe("password");

    expect(q.getByRole("note").textContent).toContain("web");
    type(username, "sarel");
    type(password, VALUE);
    press("Submit");
    expect(answers).toEqual([
      { values: { type: "login", username: "sarel", password: VALUE } },
    ]);
  });

  test("a card card shows the SV-03 warning, masks the number and the CVC, and stores every field", () => {
    const { view, input, type, press, answers } = renderItem(
      itemReq({ type: "card" }),
    );
    const text = view.container.textContent ?? "";
    expect(text).toContain("Card");
    expect(text).toContain("tricked into spending");

    const number = input("Card number");
    const code = input("CVC");
    expect(number.type).toBe("password");
    expect(code.type).toBe("password");
    expect(input("Cardholder name").type).toBe("text");
    expect(input("Expiry month (MM)").type).toBe("text");

    type(input("Cardholder name"), "Sarel Botha");
    type(number, "4242 4242 4242 4242");
    type(input("Expiry month (MM)"), "12");
    type(input("Expiry year (YYYY)"), "30");
    type(code, "123");
    press("Submit");
    expect(answers).toEqual([
      {
        values: {
          type: "card",
          cardholderName: "Sarel Botha",
          number: "4242 4242 4242 4242",
          expMonth: "12",
          expYear: "30",
          code: "123",
        },
      },
    ]);
  });

  test("a bad field is a fixed sentence, never the text typed, and nothing is sent", () => {
    const { q, input, type, press, answers } = renderItem(
      itemReq({ type: "card" }),
    );
    type(input("Card number"), "4242");
    type(input("Expiry month (MM)"), "12");
    type(input("Expiry year (YYYY)"), "30");
    press("Submit");
    expect(answers).toEqual([]);
    const alert = q.getByRole("alert").textContent ?? "";
    expect(alert).toContain("12 to 19 digits");
    expect(alert).not.toContain("4242");
  });

  test("every value is gone from the fields and the DOM after Submit", () => {
    const { view, input, type, press } = renderItem(itemReq(TAVILY));
    const key = input("Key");
    press("Show");
    type(key, VALUE);
    press("Submit");
    expect(key.value).toBe("");
    expect(key.type).toBe("password");
    expect(view.container.innerHTML).not.toContain(VALUE);
    expect(document.body.innerHTML).not.toContain(VALUE);
  });
});

describe("OB-95: run-scoped sudo password card", () => {
  const sudoReq = (overrides: Partial<SecretRequest> = {}): SecretRequest =>
    req({
      label: "Sudo password",
      purpose: "Restart Mattermost service on homelab",
      use: {
        kind: "sudo",
        deviceId: "dev_homelab00001" as Extract<
          SecretRequest["use"],
          { kind: "sudo" }
        >["deviceId"],
      },
      ...overrides,
    });

  test("shows plain run-scoped sudo copy with bot name and device name", () => {
    const { view, field } = render(sudoReq(), {
      botName: "SysAdmin",
      deviceName: "homelab",
    });
    const text = view.container.textContent ?? "";
    expect(text).toContain("SysAdmin asks for your sudo password on homelab.");
    expect(text).toContain(
      "BokyBot will type it whenever sudo asks during this run, and forgets it when the run ends.",
    );
    expect(field.maxLength).toBe(16383);
  });

  test("a tainted run-scoped sudo card shows the taint warning and sends on one Submit", () => {
    const { view, q, field, type, press, submitted } = render(
      sudoReq({ tainted: true, taintSources: ["web"] }),
      { botName: "SysAdmin", deviceName: "homelab" },
    );
    expect(q.getByRole("note").textContent).toContain("web");
    type(VALUE);
    press("Submit");
    expect(submitted).toEqual([`srq_secret0001:${VALUE}`]);
    expect(field.value).toBe("");
    expect(view.container.innerHTML).not.toContain(VALUE);
  });

  test("outcomes clearly report held-in-memory, cancelled, expired, and refused", () => {
    const use = sudoReq().use;
    expect(secretOutcome("submitted", use, "entered")).toBe(SUDO_HELD_TOAST);
    expect(secretOutcome("cancelled", use, "not_entered")).toContain(
      "Nothing was stored",
    );
    expect(secretOutcome("cancelled", use)).toContain("Cancelled");
    expect(secretOutcome("expired", use)).toContain("expired");
  });

  test("a sudo password taken from this card toasts briefly, then leaves nothing behind", async () => {
    jest.useFakeTimers();
    try {
      const pending = sudoReq();
      const { view } = render(pending);
      view.rerender(
        <SecretCard
          request={{ ...pending, status: "submitted", delivery: "entered" }}
        />,
      );
      const toast = rtl.within(view.container).getByRole("status");
      expect(toast.textContent).toBe(SUDO_HELD_TOAST);
      expect(view.container.textContent).not.toContain("forgets it");
      await rtl.act(async () => jest.advanceTimersByTime(SUDO_TOAST_MS));
      expect(view.container.textContent).toBe("");
    } finally {
      jest.useRealTimers();
    }
  });

  test("a sudo password answered before the chat opened shows no card and no toast", () => {
    const view = rtl.render(
      <SecretCard
        request={sudoReq({ status: "submitted", delivery: "entered" })}
      />,
    );
    expect(view.container.textContent).toBe("");
  });

  test("a sudo password the Hub refused still says so in place", () => {
    const view = rtl.render(
      <SecretCard
        request={sudoReq({ status: "submitted", delivery: "not_entered" })}
      />,
    );
    expect(view.container.textContent).toContain("Not used");
  });
});
