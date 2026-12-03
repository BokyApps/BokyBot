/**
 * RA-25: the chat's screen-control notice. It says what is on, for which bot and device,
 * how long is left, and its Stop calls the container's ender. Rendered with
 * `react-dom/server` and walked for its button, like the approval card.
 */
import { describe, expect, test } from "bun:test";
import type { ScreenSessionGrant } from "@bokybot/client";
import { isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  ScreenSessionNotice,
  screenSessionKey,
  screenSessionMinutesLeft,
} from "./ScreenSessionNotice.tsx";

const T0 = 1_791_000_000_000;

const grant = (over: Partial<ScreenSessionGrant> = {}): ScreenSessionGrant => ({
  deviceId: "dev_00000001" as ScreenSessionGrant["deviceId"],
  botId: "bot_00000001" as ScreenSessionGrant["botId"],
  conversationId: "cnv_00000001" as ScreenSessionGrant["conversationId"],
  expiresAt: T0 + 10 * 60_000,
  ...over,
});

/** The rendered tree's buttons, clickable, as `approval-card.test.tsx` does. */
function buttons(
  node: ReactNode,
): { label: string; disabled: boolean; click: () => void }[] {
  if (Array.isArray(node)) return node.flatMap(buttons);
  if (!isValidElement(node)) return [];
  const props = node.props as {
    children?: ReactNode;
    disabled?: boolean;
    onClick?: () => void;
  };
  if (node.type === "button") {
    const text = (child: ReactNode): string => {
      if (typeof child === "string" || typeof child === "number")
        return `${child}`;
      if (Array.isArray(child)) return child.map(text).join("");
      if (isValidElement(child))
        return text((child.props as { children?: ReactNode }).children);
      return "";
    };
    return [
      {
        label: text(props.children),
        disabled: props.disabled === true,
        click: () => props.onClick?.(),
      },
    ];
  }
  return buttons(props.children);
}

describe("the screen-control notice", () => {
  test("it names the device and bot and counts the minutes down", () => {
    const html = renderToStaticMarkup(
      <ScreenSessionNotice
        session={grant()}
        deviceName="Home VM"
        botName="Boss"
        now={T0}
        onStop={() => {}}
      />,
    );
    expect(html).toContain('role="status"');
    expect(html).toContain("Screen control on Home VM for Boss: 10 min left");
  });

  test("minutes round up, so a fresh grant never reads 9 min left", () => {
    expect(screenSessionMinutesLeft(T0 + 10 * 60_000, T0)).toBe(10);
    expect(screenSessionMinutesLeft(T0 + 10 * 60_000, T0 + 1)).toBe(10);
    expect(screenSessionMinutesLeft(T0 + 4 * 60_000, T0)).toBe(4);
    expect(screenSessionMinutesLeft(T0, T0)).toBe(0);
  });

  test("an expired grant renders nothing, even if the Hub never said it ended", () => {
    const html = renderToStaticMarkup(
      <ScreenSessionNotice
        session={grant()}
        deviceName="Home VM"
        botName="Boss"
        now={T0 + 10 * 60_000}
        onStop={() => {}}
      />,
    );
    expect(html).toBe("");
  });

  test("Stop calls the ender with the grant; a busy notice waits", () => {
    const stopped: ScreenSessionGrant[] = [];
    const session = grant();
    const found = buttons(
      ScreenSessionNotice({
        session,
        deviceName: "Home VM",
        botName: "Boss",
        now: T0,
        onStop: (s) => stopped.push(s),
      }),
    );
    expect(found.map((b) => b.label)).toEqual(["Stop"]);
    found[0]?.click();
    expect(stopped).toEqual([session]);

    const busy = buttons(
      ScreenSessionNotice({
        session,
        now: T0,
        busy: true,
        onStop: () => {
          throw new Error("a busy Stop must not fire");
        },
      }),
    );
    expect(busy[0]?.disabled).toBe(true);
    busy[0]?.click();
  });

  test("a device or bot name with control characters stays visible text", () => {
    const html = renderToStaticMarkup(
      <ScreenSessionNotice
        session={grant()}
        deviceName={"PC\u202E"}
        botName={"Bo\u200Bss"}
        now={T0}
        onStop={() => {}}
      />,
    );
    expect(html).not.toContain("\u202E");
    expect(html).not.toContain("\u200B");
    expect(html).toContain("PC\\u{202e}");
    expect(html).toContain("Bo\\u{200b}ss");
  });

  test("the key is device, bot and conversation, so two notices never collide", () => {
    expect(screenSessionKey(grant())).toBe(
      "dev_00000001:bot_00000001:cnv_00000001",
    );
    expect(
      screenSessionKey(grant({ botId: "bot_00000002" as never })),
    ).not.toBe(screenSessionKey(grant()));
  });
});
