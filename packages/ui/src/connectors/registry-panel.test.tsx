/**
 * H-52: what the registry panel puts on screen.
 *
 * Rendered with `react-dom/server`, so this needs no DOM and no browser — the component is
 * presentational by design. The security-relevant assertion is the hostile-description one:
 * index text must come out as text, never as markup.
 */
import { describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type { Bot, RegistryEntryView } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { RegistryPanel } from "./RegistryPanel.tsx";

const BUNDLED: RegistryEntryView = {
  name: "team-skill",
  description: "A skill for the team.",
  kind: "skill",
  source: { kind: "bundled" },
  installed: false,
  updateAvailable: false,
};

function panel(
  entries: readonly RegistryEntryView[],
  options: {
    loading?: boolean;
    installing?: string;
    message?: string;
    error?: string;
    onInstall?: (entry: RegistryEntryView) => void;
  } = {},
): string {
  return renderToStaticMarkup(
    <RegistryPanel
      entries={entries}
      loading={options.loading ?? false}
      {...(options.installing !== undefined
        ? { installing: options.installing }
        : {})}
      {...(options.message !== undefined ? { message: options.message } : {})}
      {...(options.error !== undefined ? { error: options.error } : {})}
      {...(options.onInstall ? { onInstall: options.onInstall } : {})}
    />,
  );
}

withDom();

describe("RegistryPanel", () => {
  test("names the trust it asks for before listing anything", () => {
    const html = panel([BUNDLED], { onInstall: () => {} });
    expect(html).toContain("install only what you trust");
    expect(html).toContain("signed index");
    expect(html).toContain("team-skill");
    expect(html).toContain("A skill for the team.");
    expect(html).toContain("Bundled with the Hub.");
    expect(html).toContain("Install");
  });

  test("index text comes out as text, never as markup", () => {
    const hostile: RegistryEntryView = {
      ...BUNDLED,
      name: "evil-skill",
      description: 'Nice skill <img src="x" onerror="steal()">',
    };
    const html = panel([hostile], { onInstall: () => {} });
    expect(html).toContain("&lt;img");
    expect(html).not.toContain("<img");
  });

  test("an installed entry says so instead of offering Install", () => {
    const html = panel([{ ...BUNDLED, installed: true }], {
      onInstall: () => {},
    });
    expect(html).toContain("Installed");
    expect(html).not.toContain("Install</button>");
  });

  test("a tree that misses the pin reads as tampering, not an update", () => {
    const html = panel(
      [{ ...BUNDLED, installed: true, updateAvailable: true }],
      { onInstall: () => {} },
    );
    expect(html).toContain("Differs from the signed index");
    expect(html).not.toContain("Update available");
  });

  test("a plugin entry says it installs later and offers no button", () => {
    const html = panel(
      [
        {
          name: "some-channel",
          description: "A future channel.",
          kind: "plugin",
          source: { kind: "bundled" },
          installed: false,
          updateAvailable: false,
        },
      ],
      { onInstall: () => {} },
    );
    expect(html).toContain("future update");
    expect(html).not.toContain("<button");
  });

  test("without a session that can step up, entries browse but do not install", () => {
    const html = panel([BUNDLED]);
    expect(html).toContain("team-skill");
    expect(html).not.toContain("<button");
    expect(html).toContain("Sign in with a session to install entries.");
  });

  test("a signed-in member is told installing is the owner's", () => {
    const html = renderToStaticMarkup(
      <RegistryPanel
        entries={[BUNDLED]}
        loading={false}
        note="Only the Hub owner installs entries."
      />,
    );
    expect(html).toContain("team-skill");
    expect(html).not.toContain("<button");
    expect(html).toContain("Only the Hub owner installs entries.");
  });

  test("loading, empty, message and error states announce themselves", () => {
    expect(panel([], { loading: true })).toContain("Loading the registry…");
    expect(panel([])).toContain("The registry is empty.");
    const done = panel([BUNDLED], {
      onInstall: () => {},
      message: "team-skill was installed.",
    });
    expect(done).toContain('role="status"');
    expect(done).toContain("team-skill was installed.");
    const failed = panel([BUNDLED], {
      onInstall: () => {},
      error: "Couldn't install that entry. Try again.",
    });
    expect(failed).toContain('role="alert"');
  });

  test("an install in flight disables the buttons", () => {
    const html = panel([BUNDLED], {
      onInstall: () => {},
      installing: "team-skill",
    });
    expect(html).toContain("Installing…");
    expect(html).toContain("disabled");
  });

  test("renders 1-click inline per-bot toggles on installed skills and toggles state", () => {
    const toggled: { botId: string; skill: string; enabled: boolean }[] = [];
    const botA: Bot = {
      ...f.boss,
      id: "bot_a" as Bot["id"],
      name: "Boss",
      skills: ["team-skill"],
    };
    const botB: Bot = {
      ...f.boss,
      id: "bot_b" as Bot["id"],
      name: "Coder",
      skills: [],
    };
    const view = rtl.render(
      <RegistryPanel
        entries={[{ ...BUNDLED, installed: true }]}
        loading={false}
        bots={[botA, botB]}
        onToggleBotSkill={(bot, skill, enabled) => {
          toggled.push({ botId: bot.id, skill, enabled });
        }}
      />,
    );
    const q = rtl.within(view.container);
    const bossBtn = q.getByRole("button", { name: "Boss" });
    const coderBtn = q.getByRole("button", { name: "Coder" });
    expect(bossBtn.getAttribute("aria-pressed")).toBe("true");
    expect(coderBtn.getAttribute("aria-pressed")).toBe("false");
    rtl.fireEvent.click(coderBtn);
    expect(toggled).toEqual([
      { botId: "bot_b", skill: "team-skill", enabled: true },
    ]);
    rtl.cleanup();
  });
});
