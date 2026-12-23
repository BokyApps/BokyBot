/** OB-55/OB-59: the Memory screen's pointer to the Wiki tab. */
import { afterEach, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { MemorySection, WikiMemorySection } from "./KnowledgePanel.tsx";

withDom();
afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
});

test("OB-59 Settings → Memory describes the wiki and past-chat search, and opens the Wiki", async () => {
  const opened: string[] = [];
  const view = rtl.render(
    <WikiMemorySection onOpen={() => opened.push("wiki")} />,
  );
  expect(
    view.getByText(
      /What bots know about you and your systems lives in the Wiki/,
    ),
  ).toBeTruthy();
  expect(view.getByText(/full-text search across past chats/)).toBeTruthy();
  expect(view.getByText(/filed in folders, pinned/)).toBeTruthy();
  rtl.fireEvent.click(view.getByRole("button", { name: "Open the wiki" }));
  expect(opened).toEqual(["wiki"]);
});

test("OB-59 Settings → Memory has no profile editors, no pending-approval list, and no legacy long-term recall list", () => {
  const view = rtl.render(<MemorySection />);
  expect(
    view.getByText(
      /What bots know about you and your systems lives in the Wiki/,
    ),
  ).toBeTruthy();
  expect(view.queryByText(/USER\.md/)).toBeNull();
  expect(view.queryByText(/MEMORY\.md/)).toBeNull();
  expect(view.queryByText("Waiting for you")).toBeNull();
  expect(view.queryByText(/Long-term memory/)).toBeNull();
  expect(view.queryByRole("textbox")).toBeNull();
});

test("OB-55 the Memory section's button changes the fragment to #wiki, so the screen can open", () => {
  window.location.hash = "#settings/memory";
  const view = rtl.render(<WikiMemorySection />);
  rtl.fireEvent.click(view.getByRole("button", { name: "Open the wiki" }));
  expect(window.location.hash).toBe("#wiki");
});
