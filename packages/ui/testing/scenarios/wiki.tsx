/**
 * OB-55: the wiki as a vault — a tree with nested folders and the read-only BokyBot page, a
 * page with a table, wikilinks and backlinks, the edit form, and OB-64's pending changes
 * (RF-17 scenario module). The screen's Hub calls never run in a static render: the pages
 * are seeded, as Routines' are.
 */
import {
  BotId,
  type WikiPageMetaView,
  type WikiPageView,
  type WikiPendingWrite,
  WikiWriteId,
} from "@bokybot/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../../src/App.tsx";
import { client } from "./clients.tsx";
import { devices } from "./fixtures.ts";
import type { Screen } from "./harness.tsx";

/**
 * OB-55: the wiki's proof pages. One nested tree, one page that uses the note constructs
 * (headings, a table, a quote, task boxes and wikilinks, one to a page that does not exist),
 * and backlinks from Router and Solar. The platform page shows the read-only folder last.
 */
const proofWikiPages: WikiPageMetaView[] = [
  {
    slug: "home-network",
    title: "Home network",
    summary: "Homelab, the router and the Wi-Fi",
    updated: "2026-11-12",
    folder: "Projects/Home server",
    links: ["router", "printer"],
  },
  {
    slug: "router",
    title: "Router",
    summary: "The Wi-Fi router and its ports",
    updated: "2026-11-09",
    folder: "Projects/Home server",
    links: ["home-network"],
  },
  {
    slug: "solar",
    title: "Solar",
    summary: "The panels and the inverter",
    updated: "2026-10-28",
    links: ["home-network"],
  },
  {
    slug: "budget",
    title: "Household budget",
    summary: "What comes in and where it goes",
    updated: "2026-11-02",
    folder: "Money",
  },
  {
    slug: "car",
    title: "Car",
    summary: "Service history",
    updated: "2026-10-20",
  },
  {
    slug: "bokybot-overview",
    title: "BokyBot overview",
    summary: "What BokyBot is",
    updated: "2026-11-11",
    platform: true,
    folder: "BokyBot",
  },
];

const proofWikiBody = `## Addresses

| Device | Address | Notes |
| --- | --- | --- |
| Homelab | 192.168.1.10 | the server |
| Router | 192.168.1.1 | see [[router|the router notes]] |
| NAS | 192.168.1.20 | backup |

> The Wi-Fi password is in the vault, never in the wiki.

- [x] Moved Homelab to the new shelf
- [ ] Label the switch ports

See [[router]] for the ports. The printer page, [[printer]], does not exist yet, so the
wiki offers to make it.`;

const proofWikiPage: WikiPageView = {
  ...(proofWikiPages[0] as WikiPageMetaView),
  body: proofWikiBody,
  sources: ["raw/2026-11-04-notes"],
};

/** OB-64: the two kinds of change that wait for a person, and a long one with its tail cut. */
const proofWikiPending: WikiPendingWrite[] = [
  {
    id: WikiWriteId.parse("wwr_0123456789ab"),
    botId: BotId.parse("bot_0123456789ab"),
    kind: "write",
    reason: "tainted",
    taintSources: ["web"],
    slug: "homelab",
    title: "Homelab",
    summary: "The home server, now on the new shelf",
    folder: "Projects/Home server",
    sources: [],
    base: `sha256:${"a".repeat(64)}`,
    preview:
      "# Homelab\n\nThe server was moved to the new shelf on 2026-11-13.\n\n- Address 192.168.1.10\n- Fans cleaned\n",
    length: 98,
    createdAt: 1_791_000_000_000,
  },
  {
    id: WikiWriteId.parse("wwr_0123456789ac"),
    botId: BotId.parse("bot_0123456789ab"),
    kind: "ingest",
    reason: "unattended",
    taintSources: [],
    title: "Router manual",
    url: "https://example.com/router-manual",
    preview:
      "Port forwarding: assign a fixed address to the device, then forward port 80 to it. The router's admin page is at 192.168.1.1.",
    length: 4_200,
    createdAt: 1_791_000_005_000,
  },
];

export const wikiScreens: readonly Screen[] = [
  {
    name: "wiki-tree",
    tab: "wiki",
    render: () =>
      renderToStaticMarkup(
        <App
          client={client(devices, "live")}
          initialTab="wiki"
          initialWiki={{
            initialPages: proofWikiPages,
            initialFolder: "Projects/Home server",
            initialOpenFolders: ["Projects", "Projects/Home server"],
          }}
        />,
      ),
  },
  {
    name: "wiki-page",
    tab: "wiki",
    render: () =>
      renderToStaticMarkup(
        <App
          client={client(devices, "live")}
          initialTab="wiki"
          initialWiki={{
            initialPages: proofWikiPages,
            initialPage: {
              page: proofWikiPage,
              revision: `sha256:${"a".repeat(64)}`,
            },
            initialFolder: "Projects/Home server",
            initialOpenFolders: ["Projects", "Projects/Home server"],
          }}
        />,
      ),
  },
  {
    name: "wiki-edit",
    tab: "wiki",
    render: () =>
      renderToStaticMarkup(
        <App
          client={client(devices, "live")}
          initialTab="wiki"
          initialWiki={{
            initialPages: proofWikiPages,
            initialEditing: {
              slug: "home-network",
              title: "Home network",
              summary: "Homelab, the router and the Wi-Fi",
              body: proofWikiPage.body,
              folder: "Projects/Home server",
              base: `sha256:${"a".repeat(64)}`,
            },
            initialFolder: "Projects/Home server",
            initialOpenFolders: ["Projects", "Projects/Home server"],
          }}
        />,
      ),
  },
  {
    name: "wiki-review",
    tab: "wiki",
    render: () =>
      renderToStaticMarkup(
        <App
          client={client(devices, "live")}
          initialTab="wiki"
          initialWiki={{
            initialPages: proofWikiPages,
            initialPending: proofWikiPending,
            initialFolder: "Projects/Home server",
            initialOpenFolders: ["Projects", "Projects/Home server"],
          }}
        />,
      ),
  },
];
