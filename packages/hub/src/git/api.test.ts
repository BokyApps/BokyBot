import { describe, expect, test } from "bun:test";
import type { GitAccountId } from "@bokybot/protocol";
import { createGitApi, GitApiError } from "./api.ts";

const GH = {
  id: "git_gh1" as GitAccountId,
  provider: "github" as const,
  baseUrl: "https://github.com",
};

const FJ = {
  id: "git_fj1" as GitAccountId,
  provider: "forgejo" as const,
  baseUrl: "https://git.example.com",
};

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function mockFetch(
  responder: (call: RecordedCall) => Response | Promise<Response>,
) {
  const calls: RecordedCall[] = [];
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    const headers: Record<string, string> = {};
    if (
      init?.headers &&
      !(init.headers instanceof Headers) &&
      !Array.isArray(init.headers)
    ) {
      for (const [k, v] of Object.entries(init.headers)) {
        if (typeof v === "string") headers[k.toLowerCase()] = v;
      }
    }
    const body =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as unknown)
        : undefined;
    const call = { url, method, headers, body };
    calls.push(call);
    return responder(call);
  }) as unknown as typeof globalThis.fetch;
  return { calls, fetch: fn };
}

describe("git/api", () => {
  test("authenticates differently for GitHub vs Forgejo and lists/searches repos", async () => {
    const mock = mockFetch((call) => {
      if (call.url === "https://api.github.com/user") {
        return Response.json({ login: "alice", email: "alice@example.com" });
      }
      if (call.url === "https://git.example.com/api/v1/user") {
        return Response.json({ username: "admin", email: "admin@example.com" });
      }
      if (call.url.startsWith("https://git.example.com/api/v1/user/repos")) {
        return Response.json([
          {
            name: "web-app",
            full_name: "acme/web-app",
            owner: { username: "acme" },
            default_branch: "main",
            private: true,
            updated_at: "2026-12-01T00:00:00Z",
          },
          {
            name: "handbook",
            full_name: "acme/handbook",
            owner: { username: "acme" },
            default_branch: "main",
            private: false,
            updated_at: "2026-12-02T00:00:00Z",
          },
        ]);
      }
      return new Response("not found", { status: 404 });
    });

    const api = createGitApi({ fetch: mock.fetch });
    expect(await api.whoami(GH, "ghp_tok")).toEqual({
      username: "alice",
      email: "alice@example.com",
    });
    expect(mock.calls[0]?.headers.authorization).toBe("Bearer ghp_tok");

    expect(await api.whoami(FJ, "fjt_tok")).toEqual({
      username: "admin",
      email: "admin@example.com",
    });
    expect(mock.calls[1]?.headers.authorization).toBe("token fjt_tok");

    const listed = await api.listRepos(FJ, "fjt_tok", { query: "web" });
    expect(listed.repos).toHaveLength(1);
    expect(listed.repos[0]).toMatchObject({
      accountId: "git_fj1",
      provider: "forgejo",
      owner: "acme",
      name: "web-app",
      fullName: "acme/web-app",
      private: true,
    });
  });

  test("readPath decodes files, detects binaries, and lists directories", async () => {
    const mock = mockFetch((call) => {
      if (call.url.includes("/contents/README.md")) {
        return Response.json({
          encoding: "base64",
          content: Buffer.from("Hello repo", "utf8").toString("base64"),
          size: 10,
          sha: "abc123",
        });
      }
      if (call.url.includes("/contents/bin.dat")) {
        return Response.json({
          encoding: "base64",
          content: Buffer.from([0, 1, 2, 3]).toString("base64"),
          size: 4,
        });
      }
      if (call.url.includes("/contents/src")) {
        return Response.json([
          { name: "index.ts", path: "src/index.ts", type: "file", size: 42 },
          { name: "nested", path: "src/nested", type: "dir" },
        ]);
      }
      return new Response("no", { status: 404 });
    });
    const api = createGitApi({ fetch: mock.fetch });
    const file = await api.readPath(
      GH,
      "tok",
      "BokyApps",
      "BokyBot",
      "README.md",
    );
    expect(file).toEqual({
      kind: "file",
      path: "README.md",
      content: "Hello repo",
      size: 10,
      sha: "abc123",
      truncated: false,
    });
    const bin = await api.readPath(GH, "tok", "BokyApps", "BokyBot", "bin.dat");
    expect(bin.content).toContain("binary file");
    const dir = await api.readPath(GH, "tok", "BokyApps", "BokyBot", "src");
    expect(dir.kind).toBe("dir");
    expect(dir.entries).toHaveLength(2);
  });

  test("issues and PRs cover listing filtering, comments, creation, and merge dialects", async () => {
    const mock = mockFetch((call) => {
      if (call.url.includes("/issues?state=open&per_page=20")) {
        return Response.json([
          {
            number: 1,
            title: "Bug",
            state: "open",
            user: { login: "alice" },
            html_url: "https://github.com/o/r/issues/1",
          },
          {
            number: 2,
            title: "PR masked as issue",
            state: "open",
            pull_request: { url: "..." },
            user: { login: "bob" },
            html_url: "https://github.com/o/r/pull/2",
          },
        ]);
      }
      if (call.url.includes("/issues?state=open&type=issues")) {
        return Response.json([
          {
            number: 5,
            title: "Server rack",
            state: "open",
            user: { username: "acme" },
            html_url: "https://git/o/r/issues/5",
          },
        ]);
      }
      if (call.method === "PUT" && call.url.endsWith("/pulls/9/merge")) {
        return Response.json({
          merged: true,
          sha: "deadbeef",
          message: "Merged",
        });
      }
      if (call.method === "POST" && call.url.endsWith("/pulls/12/merge")) {
        return new Response("", { status: 204 });
      }
      return Response.json({
        number: 3,
        title: "Created",
        html_url: "https://x/3",
      });
    });
    const api = createGitApi({ fetch: mock.fetch });

    const ghIssues = await api.listIssues(GH, "tok", "o", "r");
    expect(ghIssues).toHaveLength(1);
    expect(ghIssues[0]?.number).toBe(1);

    const fjIssues = await api.listIssues(FJ, "tok", "acme", "web-app");
    expect(fjIssues).toHaveLength(1);
    expect(fjIssues[0]?.number).toBe(5);

    const ghMerge = await api.mergePr(GH, "tok", "o", "r", 9, "squash");
    expect(ghMerge.merged).toBe(true);
    expect(mock.calls.find((c) => c.method === "PUT")?.body).toEqual({
      merge_method: "squash",
    });

    const fjMerge = await api.mergePr(
      FJ,
      "tok",
      "acme",
      "web-app",
      12,
      "rebase",
    );
    expect(fjMerge.merged).toBe(true);
    expect(mock.calls.at(-1)?.body).toEqual({ Do: "rebase" });
  });

  test("scrubs secret tokens from error messages", async () => {
    const secret = "ghp_super_secret_token_987654";
    const mock = mockFetch(
      () =>
        new Response(JSON.stringify({ message: `bad credential ${secret}` }), {
          status: 401,
        }),
    );
    const api = createGitApi({ fetch: mock.fetch });
    let err: unknown;
    try {
      await api.whoami(GH, secret);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(GitApiError);
    expect((err as GitApiError).status).toBe(401);
    expect((err as Error).message).not.toContain(secret);
    expect((err as Error).message).toContain("[secret]");
  });

  test("enforces SSRF egress policy with resolveHost + pinnedFetch for non-owners and rejects IMDS unconditionally", async () => {
    const pinnedCalls: { url: string; addresses: readonly string[] }[] = [];
    const api = createGitApi({
      lookup: async (host) => {
        if (host === "rebind.example.com") return ["10.0.0.5"];
        if (host === "imds-v6.example.com") return ["fd00:ec2::254"];
        if (host === "imds-mapped.example.com")
          return ["::ffff:169.254.169.254"];
        return ["93.184.216.34"];
      },
      pinnedFetch: async (url, _init, addresses) => {
        pinnedCalls.push({ url, addresses });
        return Response.json({ username: "ok" });
      },
    });

    // Public IP succeeds
    const ok = await api.whoami(
      { ...FJ, baseUrl: "https://pub.example.com", allowPrivate: false },
      "tok",
    );
    expect(ok.username).toBe("ok");
    expect(pinnedCalls.at(-1)?.addresses).toEqual(["93.184.216.34"]);

    // Non-owner blocked from private/loopback resolution
    await expect(
      api.whoami(
        { ...FJ, baseUrl: "https://rebind.example.com", allowPrivate: false },
        "tok",
      ),
    ).rejects.toThrow(GitApiError);

    // Owner allowed to reach private LAN Forgejo
    const privOk = await api.whoami(
      { ...FJ, baseUrl: "https://rebind.example.com", allowPrivate: true },
      "tok",
    );
    expect(privOk.username).toBe("ok");

    // AWS IMDS IPv6 & IPv4-mapped IMDS unconditionally rejected even for owners
    await expect(
      api.whoami(
        { ...FJ, baseUrl: "https://imds-v6.example.com", allowPrivate: true },
        "tok",
      ),
    ).rejects.toThrow(GitApiError);
    await expect(
      api.whoami(
        {
          ...FJ,
          baseUrl: "https://imds-mapped.example.com",
          allowPrivate: true,
        },
        "tok",
      ),
    ).rejects.toThrow(GitApiError);
  });
});
