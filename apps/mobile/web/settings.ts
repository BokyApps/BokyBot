/**
 * The mobile app's Settings drawer: every Web Settings section, as plain DOM.
 *
 * Built with `createElement` and `textContent` only — nothing from the Hub or the person is
 * ever parsed as HTML — so the page's CSP (`script-src 'self'`, no inline) holds. A value the
 * Hub shows once (a bridge token, an invite link, a TOTP key, a revealed secret) lives in a
 * notice card that goes when it is dismissed, its timer ends, the section changes or the
 * drawer closes.
 */
import type { Device } from "@bokybot/protocol";
import {
  APPROVAL_MODES,
  autoHide,
  configValueText,
  FEATURE_SWITCHES,
  PUSH_CATEGORIES,
  type ReauthPrompt,
  type SectionId,
  type SettingsService,
  settingsErrorText,
  visibleSections,
  when,
} from "../src/settings.ts";

export interface SettingsOptions {
  /** The drawer's container (`#settings`); hidden until opened. */
  root: HTMLElement;
  /** The button that opens it (`#settings-open`). */
  opener: HTMLButtonElement;
  /** Builds the service for the connected app, or undefined while signed out. */
  service: (prompt: ReauthPrompt) => SettingsService | undefined;
  /** Registers this device for push (the screen's own Notifications flow). */
  enablePush: () => Promise<void>;
  /** After sign out everywhere or a password change: every session has ended. */
  onSignedOut: () => Promise<void>;
  confirm?: (message: string) => boolean;
  /** How long a revealed secret stays on screen, in ms. Default 30 s. */
  revealMs?: number;
  now?: () => number;
}

type Child = Node | string | null | undefined | false;

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: { class?: string; attrs?: Record<string, string> } = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (props.class) node.className = props.class;
  for (const [k, v] of Object.entries(props.attrs ?? {}))
    node.setAttribute(k, v);
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    node.append(typeof c === "string" ? document.createTextNode(c) : c);
  }
  return node;
}

function button(
  label: string,
  onClick: () => void,
  attrs: Record<string, string> = {},
): HTMLButtonElement {
  const b = h("button", { attrs: { type: "button", ...attrs } }, label);
  b.addEventListener("click", onClick);
  return b;
}

interface FieldSpec {
  name: string;
  label: string;
  type?:
    | "text"
    | "password"
    | "url"
    | "email"
    | "textarea"
    | "select"
    | "checkbox";
  value?: string;
  checked?: boolean;
  required?: boolean;
  maxLength?: number;
  autocomplete?: string;
  options?: readonly (readonly [string, string])[];
}

type Values = Record<string, string>;

/** A form whose fields are read by name; password fields are emptied after every submit. */
function form(
  name: string,
  fields: readonly FieldSpec[],
  submit: string,
  onSubmit: (values: Values, checked: Record<string, boolean>) => void,
  extra: Child[] = [],
): HTMLFormElement {
  const f = h("form", {
    class: "settings-form",
    attrs: { "aria-label": name },
  });
  for (const spec of fields) {
    let input: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
    if (spec.type === "textarea") {
      input = h("textarea", { attrs: { rows: "4" } });
      input.value = spec.value ?? "";
    } else if (spec.type === "select") {
      input = h("select");
      for (const [value, label] of spec.options ?? []) {
        const o = h("option", { attrs: { value } }, label);
        input.append(o);
      }
      input.value = spec.value ?? spec.options?.[0]?.[0] ?? "";
    } else {
      input = h("input", { attrs: { type: spec.type ?? "text" } });
      if (spec.type === "checkbox") input.checked = spec.checked ?? false;
      else input.value = spec.value ?? "";
    }
    input.name = spec.name;
    if (spec.required) input.required = true;
    if (spec.maxLength && spec.type !== "select")
      (input as HTMLInputElement).maxLength = spec.maxLength;
    if (spec.autocomplete)
      input.setAttribute("autocomplete", spec.autocomplete);
    else if (spec.type === "password")
      input.setAttribute("autocomplete", "off");
    f.append(
      spec.type === "checkbox"
        ? h("label", { class: "check" }, input, ` ${spec.label}`)
        : h("label", {}, spec.label, input),
    );
  }
  for (const c of extra) if (c) f.append(c);
  f.append(h("button", { attrs: { type: "submit" } }, submit));
  f.addEventListener("submit", (event) => {
    event.preventDefault();
    const values: Values = {};
    const checked: Record<string, boolean> = {};
    // Every named control, the `extra` ones included (a fieldset of checkboxes).
    for (const i of f.querySelectorAll<
      HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
    >("input[name], textarea[name], select[name]")) {
      // By tag, not `instanceof`: a WebView and a test DOM agree on tags.
      if (i.tagName === "INPUT" && (i as HTMLInputElement).type === "checkbox")
        checked[i.name] = (i as HTMLInputElement).checked;
      else values[i.name] = i.value;
    }
    for (const i of f.querySelectorAll<HTMLInputElement>(
      'input[type="password"]',
    ))
      i.value = "";
    onSubmit(values, checked);
  });
  return f;
}

function list(items: readonly Node[], empty: string): HTMLElement {
  return items.length === 0
    ? h("p", { class: "muted" }, empty)
    : h("ul", { class: "settings-list" }, ...items.map((i) => h("li", {}, i)));
}

function row(title: string, detail: string, ...actions: Child[]): Node {
  const div = h(
    "div",
    { class: "settings-row" },
    h("span", { class: "title" }, title),
    detail ? h("span", { class: "muted" }, detail) : null,
  );
  const acts = actions.filter(Boolean);
  if (acts.length > 0) div.append(h("span", { class: "actions" }, ...acts));
  return div;
}

/** A secret the Hub shows once, as text the person can select and copy. */
function secretText(label: string, value: string): Node {
  return h(
    "div",
    { class: "secret" },
    h("span", { class: "muted" }, label),
    h("code", { attrs: { "data-secret": "" } }, value),
  );
}

export interface SettingsScreen {
  open(section?: SectionId): Promise<void>;
  close(): void;
  readonly section: SectionId | undefined;
  readonly isOpen: boolean;
}

export function mountSettings(options: SettingsOptions): SettingsScreen {
  const { root, opener } = options;
  const ask = options.confirm ?? ((m: string) => window.confirm(m));
  const now = options.now ?? (() => Date.now());
  const revealMs = options.revealMs ?? 30_000;

  const title = h(
    "h2",
    { attrs: { id: "settings-title", tabindex: "-1" } },
    "Settings",
  );
  const closeButton = button("Close", () => close(), {
    id: "settings-close",
  });
  const nav = h("nav", {
    attrs: { id: "settings-nav", "aria-label": "Settings sections" },
  });
  const status = h("p", {
    attrs: { id: "settings-status", role: "status", "aria-live": "polite" },
  });
  const noticeArea = h("div", { attrs: { id: "settings-notice" } });
  const panel = h("div", {
    attrs: { id: "settings-panel", "aria-live": "polite" },
  });
  const reauthPassword = h("input", {
    attrs: {
      id: "settings-reauth-password",
      type: "password",
      autocomplete: "current-password",
      required: "",
    },
  });
  const reauthTotp = h("input", {
    attrs: {
      id: "settings-reauth-totp",
      inputmode: "numeric",
      autocomplete: "one-time-code",
      maxlength: "8",
    },
  });
  const reauthReason = h("p", { attrs: { role: "alert" } });
  const reauthCancel = button("Cancel", () => finishReauth(null), {
    id: "settings-reauth-cancel",
  });
  const reauthForm = h(
    "form",
    {
      attrs: {
        id: "settings-reauth",
        "aria-label": "Confirm it's you",
      },
    },
    h("h3", {}, "Confirm it's you"),
    h(
      "p",
      { class: "muted" },
      "This change needs a recent sign-in. Enter your password.",
    ),
    reauthReason,
    h("label", { attrs: { for: "settings-reauth-password" } }, "Password"),
    reauthPassword,
    h(
      "label",
      { attrs: { for: "settings-reauth-totp" } },
      "Authenticator code (if you use one)",
    ),
    reauthTotp,
    h(
      "div",
      { class: "row" },
      reauthCancel,
      h("button", { attrs: { type: "submit" } }, "Confirm"),
    ),
  );
  reauthForm.hidden = true;
  root.replaceChildren(
    h("div", { class: "settings-head" }, title, closeButton),
    nav,
    status,
    reauthForm,
    noticeArea,
    panel,
  );
  root.hidden = true;
  root.setAttribute("role", "dialog");
  root.setAttribute("aria-modal", "true");
  root.setAttribute("aria-labelledby", "settings-title");
  opener.setAttribute("aria-controls", root.id || "settings");
  opener.setAttribute("aria-expanded", "false");

  let pendingReauth:
    | ((v: { password: string; totp?: string } | null) => void)
    | undefined;
  function finishReauth(v: { password: string; totp?: string } | null): void {
    const resolve = pendingReauth;
    pendingReauth = undefined;
    reauthPassword.value = "";
    reauthTotp.value = "";
    reauthReason.textContent = "";
    reauthForm.hidden = true;
    resolve?.(v);
  }
  reauthForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const password = reauthPassword.value;
    const totp = reauthTotp.value.trim();
    if (password === "") return;
    finishReauth({ password, ...(totp ? { totp } : {}) });
  });
  const prompt: ReauthPrompt = (reason) =>
    new Promise((resolve) => {
      pendingReauth?.(null);
      pendingReauth = resolve;
      reauthReason.textContent = reason ?? "";
      reauthForm.hidden = false;
      reauthPassword.focus();
    });

  let svc: SettingsService | undefined;
  let current: SectionId | undefined;
  let isOpen = false;
  let busy = false;
  let hideNotice: (() => void) | undefined;
  /** Per-section UI state that survives a re-render (an open page, a shown scan). */
  const view: {
    wikiSlug?: string | undefined;
    desktopDevice?: string | undefined;
    scan?: Node | undefined;
    lookup?:
      | { userCode: string; name: string; fingerprint: string }
      | undefined;
  } = {};

  function say(text: string): void {
    status.textContent = text;
  }
  function clearNotice(): void {
    const hide = hideNotice;
    hideNotice = undefined;
    hide?.();
    noticeArea.replaceChildren();
  }
  /** Shows a card above the section; `onHide` runs when it goes, however it goes. */
  function notice(node: Node, onHide?: () => void): () => void {
    clearNotice();
    if (!isOpen) {
      onHide?.();
      return () => {};
    }
    const card = h(
      "div",
      { class: "notice", attrs: { role: "region", "aria-label": "Notice" } },
      node,
    );
    noticeArea.replaceChildren(card);
    let gone = false;
    const hide = () => {
      if (gone) return;
      gone = true;
      card.remove();
      onHide?.();
    };
    hideNotice = hide;
    return () => {
      if (hideNotice === hide) hideNotice = undefined;
      hide();
    };
  }
  function oneTime(heading: string, ...secrets: Node[]): void {
    const dismiss: () => void = notice(
      h(
        "div",
        {},
        h("h3", {}, heading),
        h(
          "p",
          { class: "muted" },
          "Shown once. Copy it now; the Hub keeps only a fingerprint.",
        ),
        ...secrets,
        button("Done", () => dismiss(), { "data-action": "dismiss" }),
      ),
    );
  }

  async function run(
    work: () => Promise<unknown>,
    done?: string,
  ): Promise<void> {
    if (busy || !isOpen) return;
    const openedSection = current;
    busy = true;
    panel.setAttribute("aria-busy", "true");
    say("Working…");
    try {
      await work();
      if (!isOpen) return;
      // `work` may have said something itself (a test result); keep it unless told otherwise.
      if (done) say(done);
      else if (status.textContent === "Working…") say("");
    } catch (e) {
      if (isOpen) say(settingsErrorText(e));
    } finally {
      busy = false;
      panel.removeAttribute("aria-busy");
    }
    if (isOpen && current && current === openedSection) await render(current);
  }

  /** A titled block whose load can fail on its own without blanking the section. */
  async function block(
    heading: string,
    load: () => Promise<Child[]>,
  ): Promise<HTMLElement> {
    const section = h("section", {
      class: "settings-block",
      attrs: { "aria-label": heading },
    });
    section.append(h("h3", {}, heading));
    try {
      for (const c of await load()) if (c) section.append(c);
    } catch (e) {
      section.append(
        h(
          "p",
          { class: "error", attrs: { role: "alert" } },
          settingsErrorText(e),
        ),
      );
    }
    return section;
  }

  const confirmed = (message: string) => ask(message);

  // ── Sections ───────────────────────────────────────────────────────────────

  const sections: Record<
    SectionId,
    (s: SettingsService) => Promise<HTMLElement[]>
  > = {
    account: async (s) => {
      const st = await s.refresh();
      return Promise.all([
        block("Profile", async () => {
          const mode = h("select", {
            attrs: { id: "settings-approval-mode", name: "mode" },
          });
          for (const m of APPROVAL_MODES)
            mode.append(
              h(
                "option",
                { attrs: { value: m } },
                m === "yolo" ? "Full access" : m[0]?.toUpperCase() + m.slice(1),
              ),
            );
          mode.value = s.approvalMode;
          mode.addEventListener("change", () => {
            const value = mode.value;
            void run(
              () => s.rpc("user.setApprovalMode", { mode: value }),
              "Approval mode saved",
            );
          });
          return [
            h(
              "dl",
              {},
              h("dt", {}, "Signed in as"),
              h("dd", {}, st.loginName ?? "—"),
              h("dt", {}, "Role"),
              h("dd", {}, s.role === "owner" ? "Owner" : "Member"),
              h("dt", {}, "Two-step sign-in"),
              h("dd", {}, st.totp === undefined ? "—" : st.totp ? "On" : "Off"),
            ),
            h("label", {}, "Approval mode", mode),
          ];
        }),
        block("Password", async () => [
          form(
            "Change password",
            [
              {
                name: "current",
                label: "Current password",
                type: "password",
                required: true,
                autocomplete: "current-password",
              },
              {
                name: "next",
                label: "New password",
                type: "password",
                required: true,
                autocomplete: "new-password",
              },
            ],
            "Change password",
            (v) => {
              const current = v.current ?? "";
              const next = v.next ?? "";
              void run(async () => {
                await s.account((a) => a.changePassword(current, next));
                say("Password changed. Sign in again.");
                await options.onSignedOut();
              });
            },
          ),
        ]),
        block("Two-step sign-in", async () => [
          h(
            "p",
            { class: "muted" },
            st.totp
              ? "On. Replacing the authenticator turns it off until you confirm a new code."
              : "Off. Add an authenticator app for a second step at sign-in.",
          ),
          button(
            st.totp ? "Replace authenticator" : "Set up two-step sign-in",
            () =>
              void run(async () => {
                const seed = await s.account((a) => a.beginTotp());
                let dismiss = () => {};
                const confirm = form(
                  "Confirm authenticator",
                  [
                    {
                      name: "code",
                      label: "6-digit code",
                      required: true,
                      maxLength: 8,
                      autocomplete: "one-time-code",
                    },
                  ],
                  "Turn on",
                  (v) => {
                    const code = (v.code ?? "").trim();
                    void run(async () => {
                      await s.account((a) => a.enableTotp(code));
                      dismiss();
                    }, "Two-step sign-in is on");
                  },
                );
                dismiss = notice(
                  h(
                    "div",
                    {},
                    h("h3", {}, "Add this key to your authenticator app"),
                    secretText("Setup key", seed.secret),
                    confirm,
                    button("Cancel", () => dismiss()),
                  ),
                );
              }),
            { id: "settings-totp-begin" },
          ),
        ]),
        block("Passkeys", async () => {
          const keys = await s.account((a) => a.passkeys());
          return [
            list(
              keys.map((k) =>
                row(
                  k.label ?? "Passkey",
                  `added ${when(k.createdAt)}, last used ${when(k.lastUsedAt)}`,
                  button("Remove", () => {
                    if (!confirmed("Remove this passkey?")) return;
                    void run(
                      () => s.account((a) => a.removePasskey(k.id)),
                      "Passkey removed",
                    );
                  }),
                ),
              ),
              "No passkeys yet. Add one from the Hub's web page.",
            ),
          ];
        }),
        block("Sessions", async () => [
          button(
            "Sign out everywhere",
            () => {
              if (!confirmed("Sign out of every browser and device?")) return;
              void run(async () => {
                await s.account((a) => a.logoutEverywhere());
                say("Signed out everywhere");
                await options.onSignedOut();
              });
            },
            { id: "settings-logout-everywhere" },
          ),
        ]),
      ]);
    },

    notifications: async (s) => [
      await block("This device", async () => [
        button(
          "Enable notifications",
          () => void run(options.enablePush, "Notifications enabled"),
          { id: "settings-push-enable" },
        ),
      ]),
      await block("What to notify", async () => {
        const r = await s.rpc<{ preferences: Record<string, boolean> }>(
          "push.preferences.get",
        );
        return PUSH_CATEGORIES.map((c) => {
          const box = h("input", { attrs: { type: "checkbox", name: c.key } });
          box.checked = r.preferences[c.key] === true;
          box.addEventListener("change", () => {
            const value = box.checked;
            void run(
              () => s.rpc("push.preferences.set", { [c.key]: value }),
              "Saved",
            );
          });
          return h("label", { class: "check" }, box, ` ${c.label}`);
        });
      }),
    ],

    bots: async (s) => {
      const [bots, presets] = await Promise.all([
        s.rpc<{ bots: BotView[] }>("bot.list").then((r) => r.bots),
        s
          .rpc<{ modelPresets: { id: string; name: string }[] }>(
            "modelPreset.list",
          )
          .then((r) => r.modelPresets)
          .catch(() => []),
      ]);
      return [
        await block("Your bots", async () =>
          bots.map((b) =>
            h(
              "details",
              { class: "settings-item" },
              h("summary", {}, b.name),
              form(
                `Edit ${b.name}`,
                [
                  {
                    name: "name",
                    label: "Name",
                    value: b.name,
                    maxLength: 200,
                  },
                  {
                    name: "instructions",
                    label: "Instructions",
                    type: "textarea",
                    value: b.instructions ?? "",
                    maxLength: 32000,
                  },
                  {
                    name: "personality",
                    label: "Personality",
                    type: "textarea",
                    value: b.personality ?? "",
                    maxLength: 4000,
                  },
                  {
                    name: "modelPresetId",
                    label: "Model",
                    type: "select",
                    value: b.modelPresetId ?? "",
                    options: [
                      ["", "Keep the current model"],
                      ...presets.map((p) => [p.id, p.name] as const),
                    ],
                  },
                  {
                    name: "visibility",
                    label: "Who can use it",
                    type: "select",
                    value: b.visibility ?? "personal",
                    options: [
                      ["personal", "Only me"],
                      ["shared", "Everyone on this Hub"],
                    ],
                  },
                ],
                "Save",
                (v) =>
                  void run(
                    () =>
                      s.rpc("bot.update", {
                        botId: b.id,
                        name: v.name,
                        instructions: v.instructions,
                        personality: v.personality,
                        visibility: v.visibility,
                        ...(v.modelPresetId
                          ? { modelPresetId: v.modelPresetId }
                          : {}),
                      }),
                    "Bot saved",
                  ),
              ),
              button("Delete bot", () => {
                if (!confirmed(`Delete ${b.name}? Its chats go too.`)) return;
                void run(
                  () => s.rpc("bot.delete", { botId: b.id }),
                  "Bot deleted",
                );
              }),
            ),
          ),
        ),
        await block("New bot", async () => [
          form(
            "New bot",
            [
              { name: "name", label: "Name", required: true, maxLength: 200 },
              {
                name: "instructions",
                label: "Instructions",
                type: "textarea",
                maxLength: 32000,
              },
            ],
            "Create bot",
            (v) =>
              void run(
                () =>
                  s.rpc("bot.create", {
                    name: v.name,
                    ...(v.instructions ? { instructions: v.instructions } : {}),
                  }),
                "Bot created",
              ),
          ),
        ]),
      ];
    },

    brains: async (s) =>
      Promise.all([
        block("API providers", async () => {
          const r = await s.rpc<{ providers: ProviderView[] }>("provider.list");
          return [
            list(
              r.providers.map((p) =>
                row(
                  p.name,
                  `${p.kind}${p.enabled ? "" : ", off"}${p.hasKey ? ", key saved" : ""}`,
                  button(
                    "Test",
                    () =>
                      void run(async () => {
                        const t = await s.rpc<{
                          ok: boolean;
                          models: string[];
                        }>("provider.test", { providerId: p.id });
                        say(
                          t.ok
                            ? `${p.name} works: ${t.models.length} models`
                            : `${p.name} did not answer. Check its address and key.`,
                        );
                      }),
                  ),
                  button("Remove", () => {
                    if (!confirmed(`Remove ${p.name}?`)) return;
                    void run(
                      () => s.rpc("provider.remove", { providerId: p.id }),
                      "Provider removed",
                    );
                  }),
                ),
              ),
              "No API providers yet.",
            ),
            form(
              "Add provider",
              [
                { name: "name", label: "Name", required: true, maxLength: 200 },
                {
                  name: "kind",
                  label: "Kind",
                  type: "select",
                  options: [
                    ["openai-compatible", "OpenAI-compatible"],
                    ["anthropic", "Anthropic"],
                  ],
                },
                { name: "baseUrl", label: "Address (optional)", type: "url" },
                { name: "apiKey", label: "API key", type: "password" },
              ],
              "Add provider",
              (v) =>
                void run(
                  () =>
                    s.rpc("provider.add", {
                      name: v.name,
                      kind: v.kind,
                      ...(v.baseUrl ? { baseUrl: v.baseUrl } : {}),
                      ...(v.apiKey ? { apiKey: v.apiKey } : {}),
                    }),
                  "Provider added",
                ),
            ),
          ];
        }),
        block("Coding runtimes", async () => {
          const r = await s.rpc<{ runtimes: RuntimeView[] }>("runtime.list");
          return [
            list(
              r.runtimes.map((rt) =>
                row(rt.id, `${rt.status}${rt.version ? ` ${rt.version}` : ""}`),
              ),
              "No runtimes.",
            ),
            button(
              "Scan for sign-ins",
              () =>
                void run(async () => {
                  const scan = await s.rpc<{ harnesses: HarnessView[] }>(
                    "runtime.scan",
                    { fresh: true },
                  );
                  view.scan = list(
                    scan.harnesses.map((x) =>
                      row(x.id, `${x.found}, ${x.signIn}`),
                    ),
                    "Nothing found.",
                  );
                }, "Scan finished"),
            ),
            view.scan ?? null,
          ];
        }),
        block("Capabilities", async () => {
          const r = await s.rpc<{
            selections: Record<string, { model: string } | undefined>;
          }>("capability.list");
          const used = Object.entries(r.selections ?? {}).filter(
            (e): e is [string, { model: string }] => e[1] !== undefined,
          );
          return [
            list(
              used.map(([slot, v]) => row(slot, v.model)),
              "No capabilities chosen.",
            ),
          ];
        }),
        block("Model presets", async () => {
          const r = await s.rpc<{
            modelPresets: { id: string; name: string; model: string }[];
          }>("modelPreset.list");
          return [
            list(
              r.modelPresets.map((p) => row(p.name, p.model)),
              "No model presets.",
            ),
          ];
        }),
        block("Usage, last 7 days", async () => {
          const r = await s.rpc<{
            days: {
              day: string;
              requests: number;
              inputTokens: number;
              outputTokens: number;
            }[];
          }>("usage.get", { days: 7 });
          return [
            list(
              r.days.map((d) =>
                row(
                  d.day,
                  `${d.requests} requests, ${d.inputTokens + d.outputTokens} tokens`,
                ),
              ),
              "No usage yet.",
            ),
          ];
        }),
      ]),

    devices: async (s) => {
      const blocks = [
        block("Approve a device", async () => {
          const pending = view.lookup;
          if (pending) {
            return [
              row(pending.name, `key ${pending.fingerprint}`),
              form(
                "Approve device",
                [
                  {
                    name: "checkCode",
                    label: "Check code shown on the device",
                    required: true,
                    maxLength: 32,
                  },
                  {
                    name: "name",
                    label: "Name",
                    value: pending.name,
                    maxLength: 200,
                  },
                ],
                "Approve",
                (v) =>
                  void run(async () => {
                    await s.rpc("device.approve", {
                      userCode: pending.userCode,
                      checkCode: v.checkCode,
                      ...(v.name ? { name: v.name } : {}),
                    });
                    view.lookup = undefined;
                  }, "Device approved"),
              ),
              button("Cancel", () => {
                view.lookup = undefined;
                void run(async () => {});
              }),
            ];
          }
          return [
            form(
              "Look up device",
              [
                {
                  name: "userCode",
                  label: "Code shown on the device",
                  required: true,
                  maxLength: 16,
                },
              ],
              "Look up",
              (v) =>
                void run(async () => {
                  const userCode = (v.userCode ?? "").trim().toUpperCase();
                  const r = await s.rpc<{
                    request: { name: string; keyFingerprint: string };
                  }>("device.lookup", { userCode });
                  view.lookup = {
                    userCode,
                    name: r.request.name,
                    fingerprint: r.request.keyFingerprint,
                  };
                }),
            ),
          ];
        }),
        block("Paired devices", async () => {
          const devices = s.devices();
          return [
            list(
              devices.map((d) => deviceRow(s, d)),
              "No devices paired yet.",
            ),
          ];
        }),
      ];
      const desktop = view.desktopDevice;
      if (desktop)
        blocks.push(
          block("Desktop boxes", async () => {
            const r = await s.rpc<{ desktop: DesktopView }>("desktop.list", {
              deviceId: desktop,
            });
            return [
              list(
                r.desktop.boxes.map((b) =>
                  row(
                    b.name,
                    b.state,
                    b.state === "running"
                      ? button(
                          "Stop",
                          () =>
                            void run(
                              () =>
                                s.rpc("desktop.stop", {
                                  deviceId: desktop,
                                  boxId: b.id,
                                }),
                              "Desktop stopped",
                            ),
                        )
                      : null,
                    button("Delete", () => {
                      if (!confirmed(`Delete ${b.name} and its files?`)) return;
                      void run(
                        () =>
                          s.rpc("desktop.delete", {
                            deviceId: desktop,
                            boxId: b.id,
                            confirm: true,
                          }),
                        "Desktop deleted",
                      );
                    }),
                  ),
                ),
                r.desktop.online
                  ? "No desktops yet."
                  : "This device is offline.",
              ),
              r.desktop.online
                ? button(
                    "Start a desktop",
                    () =>
                      void run(
                        () => s.rpc("desktop.start", { deviceId: desktop }),
                        "Starting…",
                      ),
                  )
                : null,
              button("Hide", () => {
                view.desktopDevice = undefined;
                void run(async () => {});
              }),
            ];
          }),
        );
      return Promise.all(blocks);
    },

    vault: async (s) =>
      Promise.all([
        block("Secret Vault", async () => {
          const r = await s.rpc<{ items: VaultItemView[] }>("vault.list");
          return [
            list(
              r.items.map((item) =>
                row(
                  item.name,
                  `${item.type.replace("_", " ")}${item.status === "revoked" ? ", revoked" : ""}`,
                  button(
                    "Reveal",
                    () =>
                      void run(async () => {
                        const v = await s.rpc<{
                          values: Record<string, unknown>;
                        }>("vault.reveal", { id: item.id });
                        showRevealed(item.name, v.values);
                      }),
                    { "data-action": "reveal" },
                  ),
                  button("Delete", () => {
                    if (!confirmed(`Delete ${item.name}?`)) return;
                    void run(
                      () => s.rpc("vault.delete", { ids: [item.id] }),
                      "Deleted",
                    );
                  }),
                ),
              ),
              "Nothing in the vault yet.",
            ),
            form(
              "Add to vault",
              [
                { name: "name", label: "Name", required: true, maxLength: 200 },
                {
                  name: "type",
                  label: "Kind",
                  type: "select",
                  options: [
                    ["api_key", "API key"],
                    ["login", "Login"],
                  ],
                },
                { name: "key", label: "API key", type: "password" },
                { name: "username", label: "Username (login)" },
                {
                  name: "password",
                  label: "Password (login)",
                  type: "password",
                },
              ],
              "Add",
              (v) => {
                const values =
                  v.type === "login"
                    ? {
                        type: "login",
                        ...(v.username ? { username: v.username } : {}),
                        ...(v.password ? { password: v.password } : {}),
                      }
                    : { type: "api_key", key: v.key ?? "" };
                void run(
                  () =>
                    s.rpc("vault.add", {
                      type: v.type,
                      fields: { name: v.name },
                      values,
                    }),
                  "Added to the vault",
                );
              },
            ),
          ];
        }),
        block("Found in chats", async () => {
          const held = s.heldSecrets(now());
          return [
            list(
              held.map((q) =>
                row(
                  q.label,
                  `held until ${when(q.expiresAt)}`,
                  q.botId
                    ? button(
                        "Keep",
                        () =>
                          void run(
                            () =>
                              s.rpc("secret.keep", {
                                quarantineId: q.id,
                                use: { kind: "vault" },
                                label: q.label,
                              }),
                            "Kept in the vault",
                          ),
                      )
                    : null,
                  button(
                    "Discard",
                    () =>
                      void run(
                        () => s.rpc("secret.discard", { quarantineId: q.id }),
                        "Discarded",
                      ),
                  ),
                ),
              ),
              "Nothing held.",
            ),
          ];
        }),
      ]),

    connectors: async (s) => {
      const bots = await s
        .rpc<{ bots: BotView[] }>("bot.list")
        .then((r) => r.bots)
        .catch(() => [] as BotView[]);
      const botName = (id: string) => bots.find((b) => b.id === id)?.name ?? id;
      return Promise.all([
        block("External Bot Bridge", async () => {
          const r = await s.rpc<{ apps: BridgeAppView[] }>("bridge.list");
          return [
            list(
              r.apps.map((a) =>
                h(
                  "div",
                  {},
                  row(
                    `${a.name} (${a.slug})`,
                    `${a.enabled ? "on" : "off"}, bots: ${a.botIds.map(botName).join(", ") || "none"}, token ${a.tokenPrefix}…${a.webhookUrl ? `, webhook ${a.webhookUrl}` : ""}`,
                  ),
                  h(
                    "div",
                    { class: "actions" },
                    button(
                      a.enabled ? "Turn off" : "Turn on",
                      () =>
                        void run(
                          () =>
                            s.rpc("bridge.update", {
                              id: a.id,
                              enabled: !a.enabled,
                            }),
                          "Saved",
                        ),
                    ),
                    button("New token", () => {
                      if (
                        !confirmed(
                          `Replace ${a.name}'s token? The old one stops working.`,
                        )
                      )
                        return;
                      void run(async () => {
                        const t = await s.rpc<{ token: string }>(
                          "bridge.rotateToken",
                          { id: a.id },
                        );
                        oneTime(
                          `${a.name}: new token`,
                          secretText("Token", t.token),
                        );
                      });
                    }),
                    a.webhookUrl
                      ? button(
                          "New webhook secret",
                          () =>
                            void run(async () => {
                              const t = await s.rpc<{ webhookSecret: string }>(
                                "bridge.rotateWebhookSecret",
                                { id: a.id },
                              );
                              oneTime(
                                `${a.name}: new webhook secret`,
                                secretText("Webhook secret", t.webhookSecret),
                              );
                            }),
                        )
                      : null,
                    a.webhookUrl
                      ? button(
                          "Test webhook",
                          () =>
                            void run(async () => {
                              const t = await s.rpc<{
                                ok: boolean;
                                status?: number;
                                latencyMs: number;
                              }>("bridge.testWebhook", { id: a.id });
                              say(
                                t.ok
                                  ? `Webhook answered in ${t.latencyMs} ms`
                                  : `Webhook failed${t.status ? ` (${t.status})` : ""}`,
                              );
                            }),
                        )
                      : null,
                    button("Delete", () => {
                      if (!confirmed(`Delete ${a.name}?`)) return;
                      void run(
                        () => s.rpc("bridge.delete", { id: a.id }),
                        "Deleted",
                      );
                    }),
                  ),
                ),
              ),
              "No linked apps yet.",
            ),
            form(
              "Link an app",
              [
                {
                  name: "name",
                  label: "App name",
                  required: true,
                  maxLength: 64,
                },
                {
                  name: "webhookUrl",
                  label: "Webhook URL (optional)",
                  type: "url",
                },
                {
                  name: "secret",
                  label: "Sign webhooks with a secret",
                  type: "checkbox",
                  checked: true,
                },
              ],
              "Link app",
              (v, checked) => {
                const botIds = bots
                  .filter((b) => checked[`bot:${b.id}`])
                  .map((b) => b.id);
                void run(async () => {
                  const r = await s.rpc<{
                    token: string;
                    webhookSecret?: string;
                  }>("bridge.create", {
                    name: v.name,
                    botIds,
                    ...(v.webhookUrl
                      ? {
                          webhookUrl: v.webhookUrl,
                          generateWebhookSecret: checked.secret === true,
                        }
                      : {}),
                  });
                  oneTime(
                    `${v.name} is linked`,
                    secretText("Token", r.token),
                    r.webhookSecret
                      ? secretText("Webhook secret", r.webhookSecret)
                      : h("span"),
                  );
                });
              },
              [
                h(
                  "fieldset",
                  {},
                  h("legend", {}, "Bots it may talk to"),
                  ...bots.map((b) => {
                    const box = h("input", {
                      attrs: { type: "checkbox", name: `bot:${b.id}` },
                    });
                    return h("label", { class: "check" }, box, ` ${b.name}`);
                  }),
                ),
              ],
            ),
          ];
        }),
        block("MCP servers", async () => {
          const r = await s.rpc<{
            servers: {
              id: string;
              name: string;
              status: string;
              toolCount: number;
            }[];
          }>("mcpServer.list");
          return [
            list(
              r.servers.map((m) =>
                row(
                  m.name,
                  `${m.status}, ${m.toolCount} tools`,
                  button("Remove", () => {
                    if (!confirmed(`Remove ${m.name}?`)) return;
                    void run(
                      () => s.rpc("mcpServer.remove", { id: m.id }),
                      "Removed",
                    );
                  }),
                ),
              ),
              "No MCP servers.",
            ),
            form(
              "Add MCP server",
              [
                {
                  name: "address",
                  label: "Server URL",
                  type: "url",
                  required: true,
                },
                { name: "token", label: "Token (optional)", type: "password" },
              ],
              "Add server",
              (v) =>
                void run(async () => {
                  const r = await s.rpc<{ authorizeUrl?: string }>(
                    "mcpServer.add",
                    {
                      catalogue: "custom",
                      address: v.address,
                      ...(v.token ? { token: v.token } : {}),
                    },
                  );
                  say(
                    r.authorizeUrl
                      ? "Added. Finish signing in from the Hub's web page."
                      : "Server added",
                  );
                }),
            ),
          ];
        }),
        block("Git accounts", async () => {
          const r = await s.rpc<{
            accounts: {
              id: string;
              label: string;
              provider: string;
              status: string;
            }[];
          }>("git.account.list");
          return [
            list(
              r.accounts.map((g) =>
                row(
                  g.label,
                  `${g.provider}, ${g.status}`,
                  button("Remove", () => {
                    if (!confirmed(`Remove ${g.label}?`)) return;
                    void run(
                      () => s.rpc("git.account.remove", { id: g.id }),
                      "Removed",
                    );
                  }),
                ),
              ),
              "No Git accounts.",
            ),
            form(
              "Add Git account",
              [
                {
                  name: "provider",
                  label: "Provider",
                  type: "select",
                  options: [
                    ["github", "GitHub"],
                    ["forgejo", "Forgejo"],
                  ],
                },
                {
                  name: "label",
                  label: "Label",
                  required: true,
                  maxLength: 100,
                },
                { name: "baseUrl", label: "Address (Forgejo)", type: "url" },
                {
                  name: "token",
                  label: "Access token",
                  type: "password",
                  required: true,
                },
              ],
              "Add account",
              (v) =>
                void run(
                  () =>
                    s.rpc("git.account.add", {
                      provider: v.provider,
                      label: v.label,
                      token: v.token,
                      ...(v.baseUrl ? { baseUrl: v.baseUrl } : {}),
                    }),
                  "Git account added",
                ),
            ),
          ];
        }),
        block("Composio", async () => {
          const r = await s.rpc<{
            status: {
              connected: boolean;
              links: { toolkit: string; name: string; status: string }[];
            };
          }>("composio.status");
          return [
            h(
              "p",
              { class: "muted" },
              r.status.connected
                ? "Connected."
                : "Not connected. Connect it from the Hub's web page.",
            ),
            list(
              r.status.links.map((l) => row(l.name, l.status)),
              "No linked toolkits.",
            ),
          ];
        }),
        block("Mail and calendars", async () => {
          const r = await s.rpc<{
            connectors: {
              id: string;
              kind: string;
              label: string;
              status: string;
            }[];
          }>("connector.list");
          return [
            list(
              r.connectors.map((c) =>
                row(
                  c.label,
                  `${c.kind}, ${c.status}`,
                  button(
                    "Test",
                    () =>
                      void run(
                        () => s.rpc("connector.test", { id: c.id }),
                        "Tested",
                      ),
                  ),
                  button("Disconnect", () => {
                    if (!confirmed(`Disconnect ${c.label}?`)) return;
                    void run(
                      () => s.rpc("connector.disconnect", { id: c.id }),
                      "Disconnected",
                    );
                  }),
                ),
              ),
              "No mail or calendars.",
            ),
            form(
              "Add calendar",
              [
                {
                  name: "url",
                  label: "Calendar feed URL",
                  type: "url",
                  required: true,
                },
                { name: "name", label: "Name (optional)", maxLength: 100 },
              ],
              "Add calendar",
              (v) =>
                void run(
                  () =>
                    s.rpc("connector.connect", {
                      kind: "calendar",
                      url: v.url,
                      ...(v.name ? { name: v.name } : {}),
                    }),
                  "Calendar added",
                ),
            ),
            form(
              "Add mail",
              [
                {
                  name: "email",
                  label: "Email address",
                  type: "email",
                  required: true,
                },
                {
                  name: "appPassword",
                  label: "App password",
                  type: "password",
                  required: true,
                },
              ],
              "Add mail",
              (v) =>
                void run(
                  () =>
                    s.rpc("connector.connect", {
                      kind: "email",
                      email: v.email,
                      appPassword: v.appPassword,
                    }),
                  "Mail added",
                ),
            ),
          ];
        }),
      ]);
    },

    memory: async (s) =>
      Promise.all([
        block("Wiki", async () => {
          const r = await s.rpc<{
            pages: { slug: string; title: string; summary: string }[];
          }>("wiki.list");
          const open = view.wikiSlug;
          const editor = open ? await wikiEditor(s, open) : null;
          return [
            list(
              r.pages.map((p) =>
                row(
                  p.title,
                  p.summary,
                  button("Open", () => {
                    view.wikiSlug = p.slug;
                    void run(async () => {});
                  }),
                ),
              ),
              "No pages yet.",
            ),
            editor,
            form(
              "New page",
              [
                {
                  name: "slug",
                  label: "Page name (a-z, 0-9, -)",
                  required: true,
                  maxLength: 120,
                },
                {
                  name: "title",
                  label: "Title",
                  required: true,
                  maxLength: 200,
                },
                { name: "summary", label: "Summary", maxLength: 500 },
                { name: "body", label: "Text", type: "textarea" },
              ],
              "Create page",
              (v) =>
                void run(
                  () =>
                    s.rpc("wiki.write", {
                      slug: v.slug,
                      title: v.title,
                      summary: v.summary ?? "",
                      body: v.body ?? "",
                    }),
                  "Page saved",
                ),
            ),
          ];
        }),
        block("Waiting for approval", async () => {
          const r = await s.rpc<{
            writes: { id: string; title: string; preview: string }[];
          }>("wiki.pending");
          return [
            list(
              r.writes.map((w) =>
                row(
                  w.title,
                  w.preview.slice(0, 300),
                  button(
                    "Approve",
                    () =>
                      void run(
                        () => s.rpc("wiki.approve", { id: w.id }),
                        "Approved",
                      ),
                  ),
                  button(
                    "Discard",
                    () =>
                      void run(
                        () => s.rpc("wiki.discard", { id: w.id }),
                        "Discarded",
                      ),
                  ),
                ),
              ),
              "Nothing waiting.",
            ),
          ];
        }),
        block("Long-term memory", async () => {
          const r = await s.rpc<{
            provider: string | null;
            memories: { id: string; content: string }[];
          }>("recall.list", {});
          if (r.provider === null)
            return [h("p", { class: "muted" }, "Long-term memory is off.")];
          return [
            list(
              r.memories.map((m) =>
                row(
                  m.content.slice(0, 300),
                  "",
                  button("Forget", () => {
                    if (!confirmed("Forget this memory?")) return;
                    void run(
                      () => s.rpc("recall.forget", { id: m.id }),
                      "Forgotten",
                    );
                  }),
                ),
              ),
              "Nothing remembered yet.",
            ),
          ];
        }),
        block("Registry", async () => {
          const r = await s.rpc<{
            entries: {
              name: string;
              description: string;
              kind: string;
              installed: boolean;
              updateAvailable: boolean;
            }[];
          }>("registry.list");
          return [
            list(
              r.entries.map((e) =>
                row(
                  `${e.name} (${e.kind})`,
                  e.description,
                  !e.installed || e.updateAvailable
                    ? button(
                        e.installed ? "Update" : "Install",
                        () =>
                          void run(
                            () => s.rpc("registry.install", { name: e.name }),
                            "Installed",
                          ),
                      )
                    : h("span", { class: "muted" }, "installed"),
                ),
              ),
              "The registry is empty.",
            ),
          ];
        }),
      ]),

    people: async (s) =>
      Promise.all([
        block("Members", async () => {
          const members = await s.account((a) => a.members());
          return [
            list(
              members.map((m) =>
                row(
                  m.loginName,
                  `${m.role}${m.disabled ? ", disabled" : ""}`,
                  m.role === "owner"
                    ? null
                    : button(m.disabled ? "Enable" : "Disable", () => {
                        if (
                          !m.disabled &&
                          !confirmed(
                            `Disable ${m.loginName}? They are signed out.`,
                          )
                        )
                          return;
                        void run(
                          () =>
                            s.account((a) =>
                              a.setDisabled(m.userId, !m.disabled),
                            ),
                          m.disabled ? "Enabled" : "Disabled",
                        );
                      }),
                ),
              ),
              "Nobody yet.",
            ),
          ];
        }),
        block("Invites", async () => {
          const invites = await s.account((a) => a.invites());
          return [
            list(
              invites.map((i) =>
                row(
                  `Invite ${i.inviteId.slice(-6)}`,
                  `${i.status}, expires ${when(i.expiresAt)}`,
                  i.status === "open"
                    ? button(
                        "Revoke",
                        () =>
                          void run(
                            () => s.account((a) => a.revokeInvite(i.inviteId)),
                            "Invite revoked",
                          ),
                      )
                    : null,
                ),
              ),
              "No invites.",
            ),
            button(
              "New invite link",
              () =>
                void run(async () => {
                  const r = await s.account((a) => a.createInvite());
                  oneTime(
                    `Invite link, valid until ${when(r.expiresAt)}`,
                    secretText("Link", r.link),
                  );
                }),
              { id: "settings-invite-create" },
            ),
          ];
        }),
      ]),

    advanced: async (s) =>
      Promise.all([
        block("Features", async () => {
          const r = await s.rpc<{
            features: Record<string, boolean>;
            runtimeSandbox: boolean;
          }>("hub.settings.get");
          return FEATURE_SWITCHES.map((f) => {
            const box = h("input", {
              attrs: { type: "checkbox", name: f.key },
            });
            box.checked =
              f.key === "runtimeSandbox"
                ? r.runtimeSandbox
                : r.features[f.key] === true;
            box.addEventListener("change", () => {
              const value = box.checked;
              void run(
                () => s.rpc("hub.settings.set", { key: f.key, value }),
                "Saved",
              );
            });
            return h("label", { class: "check" }, box, ` ${f.label}`);
          });
        }),
        block("Hub updates", async () => {
          const u = await s.rpc<{
            state: string;
            canApply: boolean;
            currentVersion: string | null;
            latestVersion: string | null;
          }>("hub.update.status");
          return [
            row(
              `Version ${u.currentVersion ?? "unknown"}`,
              u.latestVersion && u.state === "available"
                ? `${u.latestVersion} is available`
                : u.state,
            ),
            button(
              "Check for updates",
              () => void run(() => s.rpc("hub.update.check"), "Checked"),
            ),
            u.canApply && u.state === "available"
              ? button("Update now", () => {
                  if (!confirmed("Update and restart the Hub now?")) return;
                  void run(
                    () =>
                      s.rpc(
                        "hub.update.apply",
                        u.latestVersion ? { version: u.latestVersion } : {},
                      ),
                    "Updating…",
                  );
                })
              : null,
          ];
        }),
        block("Hub configuration", async () => {
          const c = await s.rpc<{
            restartRequired: boolean;
            entries: {
              key: string;
              source: string;
              redacted: boolean;
              value: unknown;
            }[];
          }>("hub.config.get");
          return [
            c.restartRequired
              ? h(
                  "p",
                  { attrs: { role: "alert" } },
                  "Restart the Hub to apply changes.",
                )
              : null,
            list(
              c.entries.map((e) =>
                row(e.key, `${configValueText(e)} (${e.source})`),
              ),
              "No settings.",
            ),
          ];
        }),
        block("Skill proposals", async () => {
          const r = await s.rpc<{
            proposals: {
              id: string;
              name: string;
              kind: string;
              description: string;
              hash: string;
            }[];
          }>("skill.proposals");
          return [
            list(
              r.proposals.map((p) =>
                row(
                  `${p.name} (${p.kind})`,
                  p.description,
                  button(
                    "Approve",
                    () =>
                      void run(
                        () =>
                          s.rpc("skill.approveProposal", {
                            proposalId: p.id,
                            hash: p.hash,
                          }),
                        "Skill installed",
                      ),
                  ),
                  button(
                    "Reject",
                    () =>
                      void run(
                        () =>
                          s.rpc("skill.rejectProposal", { proposalId: p.id }),
                        "Rejected",
                      ),
                  ),
                ),
              ),
              "No proposals.",
            ),
          ];
        }),
      ]),
  };

  function deviceRow(s: SettingsService, d: Device): Node {
    const policy = h("select", {
      attrs: { "aria-label": `Approvals for ${d.name}` },
    });
    policy.append(h("option", { attrs: { value: "" } }, "Change approvals…"));
    for (const m of APPROVAL_MODES)
      policy.append(
        h("option", { attrs: { value: m } }, m === "yolo" ? "Full access" : m),
      );
    policy.addEventListener("change", () => {
      const mode = policy.value;
      if (!mode) return;
      void run(
        () => s.rpc("device.setPolicy", { deviceId: d.id, mode }),
        "Approvals saved",
      );
    });
    return row(
      d.name,
      `${d.kind}, ${d.status}`,
      policy,
      d.kind === "desktop"
        ? button("Desktops", () => {
            view.desktopDevice = d.id;
            void run(async () => {});
          })
        : null,
      button("Revoke", () => {
        if (!confirmed(`Revoke ${d.name}? It can't reconnect.`)) return;
        void run(
          () => s.rpc("device.revoke", { deviceId: d.id }),
          "Device revoked",
        );
      }),
      button("Delete", () => {
        if (!confirmed(`Delete ${d.name} and what it remembers?`)) return;
        void run(
          () => s.rpc("device.delete", { deviceId: d.id }),
          "Device deleted",
        );
      }),
    );
  }

  async function wikiEditor(s: SettingsService, slug: string): Promise<Node> {
    const r = await s.rpc<{
      page: {
        slug: string;
        title: string;
        summary: string;
        body: string;
        folder?: string;
      };
      revision: string;
    }>("wiki.read", { slug });
    return h(
      "div",
      { class: "settings-item" },
      form(
        `Edit ${r.page.title}`,
        [
          {
            name: "title",
            label: "Title",
            value: r.page.title,
            maxLength: 200,
          },
          {
            name: "summary",
            label: "Summary",
            value: r.page.summary,
            maxLength: 500,
          },
          { name: "body", label: "Text", type: "textarea", value: r.page.body },
        ],
        "Save page",
        (v) =>
          void run(
            () =>
              s.rpc("wiki.write", {
                slug,
                title: v.title,
                summary: v.summary ?? "",
                body: v.body ?? "",
                base: r.revision,
                ...(r.page.folder ? { folder: r.page.folder } : {}),
              }),
            "Page saved",
          ),
      ),
      button("Close page", () => {
        view.wikiSlug = undefined;
        void run(async () => {});
      }),
    );
  }

  /** A revealed vault item: on screen for `revealMs`, then gone. */
  function showRevealed(name: string, values: Record<string, unknown>): void {
    const dl = h("dl", { attrs: { "data-revealed": "" } });
    for (const [k, v] of Object.entries(values)) {
      if (k === "type" || typeof v !== "string" || v === "") continue;
      dl.append(h("dt", {}, k), h("dd", {}, h("code", {}, v)));
    }
    let timer: { hide(): void } | undefined;
    const dismiss = notice(
      h(
        "div",
        {},
        h("h3", {}, name),
        dl,
        h(
          "p",
          { class: "muted" },
          `Hides in ${Math.round(revealMs / 1000)} s.`,
        ),
        button("Hide", () => dismiss(), { "data-action": "hide" }),
      ),
      () => {
        dl.replaceChildren();
        timer?.hide();
      },
    );
    timer = autoHide(dismiss, revealMs);
  }

  // ── Frame ──────────────────────────────────────────────────────────────────

  async function render(id: SectionId): Promise<void> {
    if (!svc) return;
    const allowed = visibleSections(svc.role);
    const target = allowed.some((s) => s.id === id) ? id : "account";
    if (target !== current) {
      clearNotice();
      view.wikiSlug = undefined;
      view.desktopDevice = undefined;
      view.scan = undefined;
      view.lookup = undefined;
    }
    current = target;
    nav.replaceChildren(
      ...allowed.map((s) => {
        const b = button(s.label, () => void show(s.id), {
          "data-section": s.id,
        });
        if (s.id === target) b.setAttribute("aria-current", "page");
        return b;
      }),
    );
    const label = allowed.find((s) => s.id === target)?.label ?? "";
    const service = svc;
    let content: HTMLElement[];
    try {
      content = await sections[target](service);
    } catch (e) {
      content = [
        h(
          "p",
          { class: "error", attrs: { role: "alert" } },
          settingsErrorText(e),
        ),
      ];
    }
    // The drawer closed, or another section was picked, while this one loaded.
    if (!isOpen || current !== target || svc !== service) return;
    panel.replaceChildren(
      h("h2", { attrs: { id: "settings-section-title" } }, label),
      ...content,
    );
    panel.setAttribute("aria-labelledby", "settings-section-title");
    panel.dataset.section = target;
  }

  async function show(id: SectionId): Promise<void> {
    if (busy) return;
    say("");
    await render(id);
  }

  async function open(section: SectionId = "account"): Promise<void> {
    svc = options.service(prompt);
    if (!svc) {
      say("Sign in to open Settings.");
      return;
    }
    isOpen = true;
    root.hidden = false;
    opener.setAttribute("aria-expanded", "true");
    say("");
    await svc.refresh();
    title.focus();
    current = undefined;
    await render(section);
  }

  function close(): void {
    if (!isOpen && root.hidden) return;
    isOpen = false;
    finishReauth(null);
    clearNotice();
    panel.replaceChildren();
    nav.replaceChildren();
    say("");
    root.hidden = true;
    opener.setAttribute("aria-expanded", "false");
    svc = undefined;
    current = undefined;
    opener.focus();
  }

  opener.addEventListener("click", () => void open());
  root.addEventListener("keydown", (event) => {
    if ((event as KeyboardEvent).key === "Escape") close();
  });

  return {
    open,
    close,
    get section() {
      return current;
    },
    get isOpen() {
      return isOpen;
    },
  };
}

interface BotView {
  id: string;
  name: string;
  instructions?: string;
  personality?: string;
  modelPresetId?: string;
  visibility?: "personal" | "shared";
}
interface ProviderView {
  id: string;
  name: string;
  kind: string;
  enabled: boolean;
  hasKey: boolean;
}
interface RuntimeView {
  id: string;
  status: string;
  version?: string;
}
interface HarnessView {
  id: string;
  found: string;
  signIn: string;
}
interface DesktopView {
  online: boolean;
  boxes: { id: string; name: string; state: string }[];
}
interface VaultItemView {
  id: string;
  name: string;
  type: string;
  status: string;
}
interface BridgeAppView {
  id: string;
  name: string;
  slug: string;
  enabled: boolean;
  botIds: string[];
  tokenPrefix: string;
  webhookUrl: string | null;
}
