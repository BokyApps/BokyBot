import { describe, expect, test } from "bun:test";
import { DesktopOpenError } from "@bokybot/client";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { DesktopBoxId, type Message } from "@bokybot/protocol";
import { fixtures as f } from "@bokybot/protocol/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { DesktopLinkList } from "./DesktopLinkList.tsx";
import { MessageRow } from "./MessageRow.tsx";

withDom();

const BOX_ID = DesktopBoxId.parse("dsb_hilda0001");

describe("DesktopLinkList & MessageRow inline Open desktop button", () => {
  test("renders Open desktop (<device>) inline on direct chat replies and delivered Task completed reports", () => {
    const hilda = { ...f.pc, name: "Hilda", status: "online" as const };
    const reportMessage: Message = {
      ...f.answer,
      text: "**Task completed:** Start desktop on Hilda\n\nYour desktop box is ready.",
      desktops: [
        {
          deviceId: hilda.id,
          boxId: BOX_ID,
          deviceName: "Hilda",
        },
      ],
    };
    const html = renderToStaticMarkup(
      <MessageRow
        message={reportMessage}
        last={true}
        live="idle"
        bot={f.boss}
        userAvatar={undefined}
        devices={[hilda]}
        stepsByRun={{}}
        voiceTts={false}
        xPosts={undefined}
        doneAnimationRunId={undefined}
        onDone={undefined}
        onOpenTrace={undefined}
        showAttachment={() => {}}
      />,
    );
    expect(html).toContain("Task completed:");
    expect(html).toContain("Desktop on Hilda");
    expect(html).toContain("Open desktop (Hilda)");
  });

  test("tapping Open desktop mints the box session and opens a new tab", async () => {
    const opened: string[] = [];
    const minted: Array<{ deviceId?: string | undefined; boxId: string }> = [];
    const hilda = { ...f.pc, name: "Hilda", status: "online" as const };

    const view = rtl.render(
      <DesktopLinkList
        desktops={[{ deviceId: hilda.id, boxId: BOX_ID, deviceName: "Hilda" }]}
        devices={[hilda]}
        openBox={async (ref) => {
          minted.push(ref);
          return { url: `/desktop/${ref.boxId}/` };
        }}
        openWindow={(url) => {
          opened.push(url);
          return {} as Window;
        }}
      />,
    );

    const btn = view.getByRole("button", { name: "Open desktop (Hilda)" });
    rtl.fireEvent.click(btn);
    await rtl.waitFor(() => {
      expect(minted).toEqual([{ deviceId: hilda.id, boxId: BOX_ID }]);
      expect(opened).toEqual([`/desktop/${BOX_ID}/`]);
    });
  });

  test("falls back to a direct link when a mobile browser blocks window.open after await", async () => {
    const hilda = { ...f.pc, name: "Hilda", status: "online" as const };
    const view = rtl.render(
      <DesktopLinkList
        desktops={[{ deviceId: hilda.id, boxId: BOX_ID, deviceName: "Hilda" }]}
        devices={[hilda]}
        openBox={async (ref) => ({ url: `/desktop/${ref.boxId}/` })}
        openWindow={() => null}
      />,
    );

    rtl.fireEvent.click(
      view.getByRole("button", { name: "Open desktop (Hilda)" }),
    );
    const link = await view.findByRole("link", {
      name: "tap here to open desktop",
    });
    expect(link.getAttribute("href")).toBe(`/desktop/${BOX_ID}/`);
    expect(link.getAttribute("target")).toBe("_blank");
  });

  test("shows offline hint and surfaces stopped/offline errors gracefully", async () => {
    const offlineHilda = {
      ...f.pc,
      name: "Hilda",
      status: "offline" as const,
    };
    const view = rtl.render(
      <DesktopLinkList
        desktops={[
          { deviceId: offlineHilda.id, boxId: BOX_ID, deviceName: "Hilda" },
        ]}
        devices={[offlineHilda]}
        openBox={async () => {
          throw new DesktopOpenError(
            409,
            "desktop_stopped",
            "That desktop is stopped. Start it again or ask a bot to start it.",
          );
        }}
        openWindow={() => ({}) as Window}
      />,
    );

    expect(view.getByText("Device offline")).toBeTruthy();
    rtl.fireEvent.click(
      view.getByRole("button", { name: "Open desktop (Hilda)" }),
    );
    const alert = await view.findByRole("alert");
    expect(alert.textContent).toContain("That desktop is stopped");
  });

  test("renders Sandbox desktop card without a host deviceId and mints by boxId alone", async () => {
    const sandboxBox = DesktopBoxId.parse("dsb_sb1234567890abcdef12");
    const minted: Array<{ deviceId?: string | undefined; boxId: string }> = [];
    const opened: string[] = [];

    const view = rtl.render(
      <DesktopLinkList
        desktops={[{ boxId: sandboxBox, sandbox: true, deviceName: "Sandbox" }]}
        devices={[]}
        openBox={async (ref) => {
          minted.push(ref);
          return { url: `/desktop/${ref.boxId}/` };
        }}
        openWindow={(url) => {
          opened.push(url);
          return {} as Window;
        }}
      />,
    );

    expect(view.getByText("Sandbox desktop")).toBeTruthy();
    const btn = view.getByRole("button", { name: "Open sandbox desktop" });
    rtl.fireEvent.click(btn);
    await rtl.waitFor(() => {
      expect(minted).toEqual([{ boxId: sandboxBox }]);
      expect(opened).toEqual([`/desktop/${sandboxBox}/`]);
    });
  });
});
