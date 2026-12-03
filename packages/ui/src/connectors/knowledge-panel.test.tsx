/** OB-55/OB-59: the Memory screen's pointer to the Wiki tab. OB-60's long-term memory has its
 * own suite in `long-term-memory.test.tsx`. */
import { afterEach, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { MemorySection, WikiMemorySection } from "./KnowledgePanel.tsx";

withDom();
afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
});

function hub(answers: Record<string, (params: unknown) => unknown>) {
  const calls: [string, unknown][] = [];
  const client = {
    request: async (method: string, params: unknown) => {
      calls.push([method, params]);
      const answer = answers[method];
      if (!answer) throw new Error(`unexpected ${method}`);
      return answer(params);
    },
  } as never;
  return { client, calls };
}

test("OB-59 Settings → Memory says what bots know lives in the Wiki, and opens it", async () => {
  const opened: string[] = [];
  const view = rtl.render(
    <WikiMemorySection onOpen={() => opened.push("wiki")} />,
  );
  expect(
    view.getByText(
      "What bots know about you and your systems now lives in the Wiki.",
    ),
  ).toBeTruthy();
  expect(view.getByText(/filed in folders and linked/)).toBeTruthy();
  rtl.fireEvent.click(view.getByRole("button", { name: "Open the wiki" }));
  expect(opened).toEqual(["wiki"]);
});

test("OB-59 Settings → Memory has no profile editors and no pending-approval list", async () => {
  const { client } = hub({
    "recall.list": () => ({ provider: null, editable: false, memories: [] }),
  });
  const view = rtl.render(<MemorySection client={client} />);
  expect(
    view.getByText(
      "What bots know about you and your systems now lives in the Wiki.",
    ),
  ).toBeTruthy();
  // U-13's editors and SEC-25's review list are gone with profile memory.
  expect(view.queryByText(/USER\.md/)).toBeNull();
  expect(view.queryByText(/MEMORY\.md/)).toBeNull();
  expect(view.queryByText("Waiting for you")).toBeNull();
  expect(view.queryByRole("textbox")).toBeNull();
  await rtl.waitFor(() =>
    expect(view.getByText("Long-term memory is off on this Hub.")).toBeTruthy(),
  );
});

test("OB-55 the Memory section's button changes the fragment to #wiki, so the screen can open", () => {
  window.location.hash = "#settings/memory";
  const view = rtl.render(<WikiMemorySection />);
  rtl.fireEvent.click(view.getByRole("button", { name: "Open the wiki" }));
  expect(window.location.hash).toBe("#wiki");
});
