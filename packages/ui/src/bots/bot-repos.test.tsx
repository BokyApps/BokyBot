import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type {
  BotId,
  BotRepoAccess,
  GitAccountId,
  GitAccountView,
  GitRepoSummary,
} from "@bokybot/protocol";
import { BotRepos, type BotReposClient } from "./BotRepos.tsx";

withDom();

afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
});

const ACCOUNT: GitAccountView = {
  id: "git_fj01" as GitAccountId,
  provider: "forgejo",
  label: "Team Forgejo",
  baseUrl: "https://git.example.com",
  username: "forge-admin",
  status: "connected",
  createdAt: 1_791_000_000_000,
  updatedAt: 1_791_000_000_000,
};

const CATALOG: GitRepoSummary[] = [
  {
    accountId: "git_fj01" as GitAccountId,
    provider: "forgejo",
    owner: "acme",
    name: "web-app",
    fullName: "acme/web-app",
    description: "Infrastructure services and automation",
    defaultBranch: "main",
    private: true,
    htmlUrl: "https://git.example.com/acme/web-app",
    cloneUrl: "https://git.example.com/acme/web-app.git",
  },
  {
    accountId: "git_fj01" as GitAccountId,
    provider: "forgejo",
    owner: "acme",
    name: "handbook",
    fullName: "acme/handbook",
    description: "Staff policies",
    defaultBranch: "main",
    private: false,
    htmlUrl: "https://git.example.com/acme/handbook",
    cloneUrl: "https://git.example.com/acme/handbook.git",
  },
];

describe("BotRepos", () => {
  test("browses, searches, adds via picker and manual URL, updates permissions, removes, and syncs clones", async () => {
    let current: BotRepoAccess[] = [];
    const syncCalls: unknown[] = [];
    const client: BotReposClient = {
      gitAccountList: async () => ({ accounts: [ACCOUNT] }),
      gitRepos: async () => ({ repos: CATALOG, hasMore: false }),
      gitBotSync: async (input) => {
        syncCalls.push(input);
        return {
          results: [
            {
              accountId: ACCOUNT.id,
              owner: "acme",
              name: "web-app",
              ok: true,
              status: "cloned",
              branch: "main",
            },
          ],
        };
      },
    };

    const q = rtl.render(
      <BotRepos
        botId={"bot_01" as BotId}
        repos={current}
        busy={false}
        client={client}
        initialAccounts={[ACCOUNT]}
        initialCatalog={CATALOG}
        onChange={(next) => {
          current = next;
          q.rerender(
            <BotRepos
              botId={"bot_01" as BotId}
              repos={current}
              busy={false}
              client={client}
              initialAccounts={[ACCOUNT]}
              initialCatalog={CATALOG}
              onChange={(updated) => {
                current = updated;
              }}
            />,
          );
        }}
      />,
    );

    rtl.fireEvent.click(q.getByRole("button", { name: "Add repository" }));

    // Search filters catalog to web-app
    const searchInput = q.getByPlaceholderText(
      "Search repositories…",
    ) as HTMLInputElement;
    rtl.fireEvent.change(searchInput, { target: { value: "infra" } });
    expect(q.container.textContent).toContain("acme/web-app");
    expect(q.container.textContent).not.toContain("acme/handbook");

    const pickerAdd = q.getAllByRole("button", { name: "Add" })[0];
    if (!pickerAdd) throw new Error("expected picker Add button");
    rtl.fireEvent.click(pickerAdd);
    expect(current).toHaveLength(1);
    expect(current[0]).toMatchObject({
      owner: "acme",
      name: "web-app",
      permission: "branch_pr",
    });

    // Clear search and add manually via URL paste
    const manualInput = q.getByPlaceholderText(
      "owner/repo or https://git.example.com/org/repo",
    ) as HTMLInputElement;
    rtl.fireEvent.change(manualInput, {
      target: { value: "https://git.example.com/acme/docs.git" },
    });
    const addButtons = q.getAllByRole("button", { name: "Add" });
    const manualAdd = addButtons.at(-1);
    if (!manualAdd) throw new Error("expected manual Add button");
    rtl.fireEvent.click(manualAdd);
    expect(current).toHaveLength(2);
    expect(current[1]?.name).toBe("docs");

    // Re-render with both entries so handlers see latest state cleanly
    const updates: BotRepoAccess[][] = [];
    q.rerender(
      <BotRepos
        botId={"bot_01" as BotId}
        repos={current}
        busy={false}
        client={client}
        initialAccounts={[ACCOUNT]}
        initialCatalog={CATALOG}
        onChange={(next) => updates.push(next)}
      />,
    );

    const permSelect = q.getByLabelText(
      "Permission for acme/web-app",
    ) as HTMLSelectElement;
    rtl.fireEvent.change(permSelect, { target: { value: "write" } });
    expect(updates[0]?.[0]?.permission).toBe("write");

    const removeButtons = q.getAllByRole("button", { name: "Remove" });
    const secondRemove = removeButtons[1];
    if (!secondRemove) throw new Error("expected second Remove button");
    rtl.fireEvent.click(secondRemove);
    expect(updates[1]).toHaveLength(1);

    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Sync clones now" }));
    });
    expect(syncCalls).toEqual([{ botId: "bot_01" }]);
    expect(q.container.textContent).toContain("cloned (main)");
  });

  test("skips automatic listing for unverified accounts and allows adding owner/repo manually", async () => {
    const unverified: GitAccountView = {
      ...ACCOUNT,
      id: "git_unv01" as GitAccountId,
      label: "Node Forgejo",
      status: "unverified",
    };
    let browseCalls = 0;
    let current: BotRepoAccess[] = [];
    const client: BotReposClient = {
      gitAccountList: async () => ({ accounts: [unverified] }),
      gitRepos: async () => {
        browseCalls += 1;
        return { repos: [], hasMore: false };
      },
      gitBotSync: async () => ({ results: [] }),
    };

    const q = rtl.render(
      <BotRepos
        botId={"bot_01" as BotId}
        repos={current}
        busy={false}
        client={client}
        initialAccounts={[unverified]}
        onChange={(next) => {
          current = next;
        }}
      />,
    );

    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Add repository" }));
    });

    expect(browseCalls).toBe(0);
    expect(q.container.textContent).toContain("Saved without Hub verification");

    const manualInput = q.getByPlaceholderText(
      "owner/repo or https://git.example.com/org/repo",
    ) as HTMLInputElement;
    rtl.fireEvent.change(manualInput, { target: { value: "acme/web-app" } });
    rtl.fireEvent.click(q.getByRole("button", { name: "Add" }));

    expect(current).toEqual([
      {
        accountId: unverified.id,
        provider: "forgejo",
        baseUrl: "https://git.example.com",
        owner: "acme",
        name: "web-app",
        permission: "branch_pr",
      },
    ]);
  });
});
