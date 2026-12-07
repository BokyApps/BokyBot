import { afterEach, describe, expect, test } from "bun:test";
import { rtl, withDom } from "@bokybot/client/testing/rtl";
import type { GitAccountId, GitAccountView } from "@bokybot/protocol";
import {
  type GitAccountsClient,
  GitAccountsSection,
} from "./GitAccountsSection.tsx";

withDom();

afterEach(async () => {
  await rtl.act(async () => rtl.cleanup());
});

const GH_ACCOUNT: GitAccountView = {
  id: "git_gh01" as GitAccountId,
  provider: "github",
  label: "Work GitHub",
  baseUrl: "https://github.com",
  username: "alice",
  email: "alice@example.com",
  status: "connected",
  createdAt: 1_791_000_000_000,
  updatedAt: 1_791_000_000_000,
};

const FJ_ACCOUNT: GitAccountView = {
  id: "git_fj01" as GitAccountId,
  provider: "forgejo",
  label: "Team Forgejo",
  baseUrl: "https://git.example.com",
  username: "forge-admin",
  status: "connected",
  createdAt: 1_791_000_001_000,
  updatedAt: 1_791_000_001_000,
};

function makeClient(
  accounts: GitAccountView[] = [],
  overrides: Partial<GitAccountsClient> = {},
): GitAccountsClient & {
  added: unknown[];
  updated: unknown[];
  removed: string[];
  tested: string[];
} {
  const added: unknown[] = [];
  const updated: unknown[] = [];
  const removed: string[] = [];
  const tested: string[] = [];
  let list = [...accounts];
  return {
    added,
    updated,
    removed,
    tested,
    gitAccountList: async () => ({ accounts: list }),
    gitAccountAdd: async (input) => {
      added.push(input);
      const verified = input.verify !== false;
      const username =
        input.username?.trim() || (verified ? "added-user" : undefined);
      const next: GitAccountView = {
        id: (input.provider === "forgejo"
          ? "git_newfj"
          : "git_newgh") as GitAccountId,
        provider: input.provider,
        label: input.label,
        baseUrl: input.baseUrl ?? "https://github.com",
        ...(username ? { username } : {}),
        ...(input.email ? { email: input.email } : {}),
        status: verified ? "connected" : "unverified",
        createdAt: 1_791_000_002_000,
        updatedAt: 1_791_000_002_000,
      };
      list = [...list, next];
      return { account: next };
    },
    gitAccountUpdate: async (input) => {
      updated.push(input);
      const cur = list.find((a) => a.id === input.id) ?? list[0];
      if (!cur) throw new Error("expected account");
      const next: GitAccountView = {
        ...cur,
        ...(input.label ? { label: input.label } : {}),
        ...(input.username === null
          ? {}
          : input.username !== undefined
            ? { username: input.username }
            : {}),
        ...(input.token !== undefined
          ? { status: input.verify === false ? "unverified" : "connected" }
          : {}),
        updatedAt: 1_791_000_003_000,
      };
      if (input.username === null) delete next.username;
      list = list.map((a) => (a.id === input.id ? next : a));
      return { account: next };
    },
    gitAccountRemove: async (id) => {
      removed.push(id);
      list = list.filter((a) => a.id !== id);
      return { removed: true };
    },
    gitAccountTest: async (id) => {
      tested.push(id);
      const cur = list.find((a) => a.id === id) ?? list[0];
      if (!cur) throw new Error("expected account");
      return { account: { ...cur, status: "connected" } };
    },
    ...overrides,
  };
}

describe("GitAccountsSection", () => {
  test("adds GitHub and Forgejo accounts and clears PAT input on save", async () => {
    const client = makeClient([]);
    const q = rtl.render(
      <GitAccountsSection client={client} initialAccounts={[]} />,
    );

    rtl.fireEvent.click(q.getByRole("button", { name: "Add Git account" }));

    const providerSelect = q.getByLabelText("Provider") as HTMLSelectElement;
    rtl.fireEvent.change(providerSelect, { target: { value: "forgejo" } });

    const labelInput = q.getByLabelText("Account label") as HTMLInputElement;
    rtl.fireEvent.change(labelInput, { target: { value: "Acme Forgejo" } });

    const serverInput = q.getByLabelText(
      "Forgejo server URL",
    ) as HTMLInputElement;
    rtl.fireEvent.change(serverInput, {
      target: { value: "https://git.example.com" },
    });

    const tokenInput = q.getByLabelText(
      "Personal Access Token (PAT)",
    ) as HTMLInputElement;
    rtl.fireEvent.change(tokenInput, {
      target: { value: "fjt_secret_pat_value" },
    });

    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Verify & save" }));
    });

    expect(client.added).toEqual([
      {
        provider: "forgejo",
        label: "Acme Forgejo",
        baseUrl: "https://git.example.com",
        token: "fjt_secret_pat_value",
        verify: true,
      },
    ]);
    expect(q.container.textContent).toContain("Acme Forgejo");
    expect(q.container.textContent).not.toContain("fjt_secret_pat_value");
  });

  test("saves unverified Forgejo credentials for Node-only servers and supports unverified token rotation", async () => {
    const client = makeClient([]);
    const q = rtl.render(
      <GitAccountsSection client={client} initialAccounts={[]} />,
    );

    rtl.fireEvent.click(q.getByRole("button", { name: "Add Git account" }));

    rtl.fireEvent.change(q.getByLabelText("Provider"), {
      target: { value: "forgejo" },
    });
    rtl.fireEvent.change(q.getByLabelText("Account label"), {
      target: { value: "Node Forgejo" },
    });
    rtl.fireEvent.change(q.getByLabelText("Forgejo server URL"), {
      target: { value: "https://git.example.com" },
    });
    rtl.fireEvent.change(q.getByLabelText("Personal Access Token (PAT)"), {
      target: { value: "fjt_node_only_token" },
    });
    rtl.fireEvent.change(q.getByLabelText("Username (optional)"), {
      target: { value: "alice" },
    });

    await rtl.act(async () => {
      rtl.fireEvent.click(
        q.getByRole("button", { name: "Save without verifying" }),
      );
    });

    expect(client.added).toEqual([
      {
        provider: "forgejo",
        label: "Node Forgejo",
        baseUrl: "https://git.example.com",
        token: "fjt_node_only_token",
        username: "alice",
        verify: false,
      },
    ]);
    expect(q.container.textContent).toContain("Node Forgejo");
    expect(q.container.textContent).toContain("Unverified");
    expect(q.container.textContent).toContain("@alice");

    // Rotate token without verifying
    rtl.fireEvent.click(q.getByRole("button", { name: "Update token" }));
    rtl.fireEvent.change(
      q.getByLabelText("New Personal Access Token (leave blank to keep)"),
      { target: { value: "fjt_rotated_unverified" } },
    );
    await rtl.act(async () => {
      rtl.fireEvent.click(
        q.getByRole("button", { name: "Save without verifying" }),
      );
    });

    expect(client.updated).toEqual([
      {
        id: "git_newfj",
        label: "Node Forgejo",
        token: "fjt_rotated_unverified",
        verify: false,
        email: null,
      },
    ]);
  });

  test("supports test, token rotation, and two-step removal", async () => {
    const client = makeClient([GH_ACCOUNT, FJ_ACCOUNT]);
    const q = rtl.render(
      <GitAccountsSection
        client={client}
        initialAccounts={[GH_ACCOUNT, FJ_ACCOUNT]}
      />,
    );

    expect(q.container.textContent).toContain("Work GitHub");
    expect(q.container.textContent).toContain("Team Forgejo");

    // Test first account
    const testBtns = q.getAllByRole("button", { name: "Test" });
    const firstTest = testBtns[0];
    if (!firstTest) throw new Error("expected Test button");
    await rtl.act(async () => {
      rtl.fireEvent.click(firstTest);
    });
    expect(client.tested).toEqual(["git_gh01"]);

    // Update token on second account
    const updateBtns = q.getAllByRole("button", { name: "Update token" });
    const secondUpdate = updateBtns[1];
    if (!secondUpdate) throw new Error("expected Update token button");
    rtl.fireEvent.click(secondUpdate);
    const newToken = q.getByLabelText(
      "New Personal Access Token (leave blank to keep)",
    ) as HTMLInputElement;
    rtl.fireEvent.change(newToken, { target: { value: "fjt_rotated_token" } });
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Verify & save" }));
    });
    expect(client.updated).toHaveLength(1);

    // Two-step remove first account
    const removeBtns = q.getAllByRole("button", { name: "Remove" });
    const firstRemove = removeBtns[0];
    if (!firstRemove) throw new Error("expected Remove button");
    rtl.fireEvent.click(firstRemove);
    expect(q.container.textContent).toContain("Removing this account revokes");
    await rtl.act(async () => {
      rtl.fireEvent.click(q.getByRole("button", { name: "Confirm remove" }));
    });
    expect(client.removed).toEqual(["git_gh01"]);
    expect(q.container.textContent).not.toContain("Work GitHub");
    expect(q.container.textContent).toContain("Team Forgejo");
  });
});
