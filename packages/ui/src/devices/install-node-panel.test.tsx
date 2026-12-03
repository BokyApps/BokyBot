/**
 * RA-15: Settings > Devices > "Add a device" shows this Hub's two install one-liners and the
 * plain downloads, with the Hub's own address in each, and says when they can't work.
 */
import { afterEach, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import { renderToStaticMarkup } from "react-dom/server";
import {
  InstallNodePanel,
  installCommands,
  NODE_DOWNLOADS,
  originIsSafe,
} from "./InstallNodePanel.tsx";

withDom();
afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
});

const HUB = "https://hub.example.com";

test("the Linux and PowerShell one-liners fetch this Hub's own installer scripts", () => {
  const c = installCommands(HUB);
  expect(c.linux).toBe(
    "curl -fsSL https://hub.example.com/install/node.sh | sh",
  );
  expect(c.windows).toBe("irm https://hub.example.com/install/node.ps1 | iex");
  const html = renderToStaticMarkup(<InstallNodePanel origin={HUB} />);
  expect(html).toContain(c.linux);
  expect(html).toContain(c.windows);
  // No token rides in a command: approval happens in the signed-in browser (H-12).
  expect(html).not.toMatch(/token/i);
});

test("every manual download links a build the Hub serves, with its checksum beside it", () => {
  const html = renderToStaticMarkup(<InstallNodePanel origin={HUB} />);
  // The names routes.ts's BINARY_PATTERN allows, and nothing else.
  expect(NODE_DOWNLOADS.map((d) => d.file)).toEqual([
    "bokybot-node-linux-x64",
    "bokybot-node-linux-arm64",
    "bokybot-node-windows-x64.exe",
  ]);
  for (const d of NODE_DOWNLOADS) {
    expect(html).toContain(`href="${HUB}/install/${d.file}"`);
    expect(html).toContain(`href="${HUB}/install/${d.file}.sha256"`);
  }
  expect(html).toContain(
    "./bokybot-node-linux-x64 login --hub https://hub.example.com",
  );
  expect(html).toContain(
    ".\\bokybot-node-windows-x64.exe login --hub https://hub.example.com",
  );
});

test("a page open over LAN http warns that the downloads would be in the clear; loopback and https don't", () => {
  expect(originIsSafe("https://hub.example.com")).toBe(true);
  expect(originIsSafe("http://localhost:8080")).toBe(true);
  expect(originIsSafe("http://127.0.0.1:8080")).toBe(true);
  expect(originIsSafe("http://192.168.1.20:8080")).toBe(false);
  expect(originIsSafe("not a url")).toBe(false);
  const warn = "open over plain http";
  expect(
    renderToStaticMarkup(
      <InstallNodePanel origin="http://192.168.1.20:8080" />,
    ),
  ).toContain(warn);
  expect(renderToStaticMarkup(<InstallNodePanel origin={HUB} />)).not.toContain(
    warn,
  );
});

test("Copy puts the exact command on the clipboard and says so", async () => {
  const copied: string[] = [];
  const view = rtl.render(
    <InstallNodePanel
      origin={HUB}
      copy={async (t) => {
        copied.push(t);
      }}
    />,
  );
  const [linuxCopy] = view.getAllByRole("button", { name: "Copy" });
  if (!linuxCopy) throw new Error("no Copy button");
  await rtl.act(async () => {
    rtl.fireEvent.click(linuxCopy);
  });
  expect(copied).toEqual([installCommands(HUB).linux]);
  expect(view.getByRole("button", { name: "Copied" })).toBeTruthy();
});

test("with no page address there is nothing to fill in, so the panel isn't shown", () => {
  expect(renderToStaticMarkup(<InstallNodePanel origin="" />)).toBe("");
});
