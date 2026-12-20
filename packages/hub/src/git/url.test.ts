import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import {
  cloneUrlOf,
  normalizeGitBaseUrl,
  parseRepoRef,
  repoLocalDir,
} from "./url.ts";

describe("git/url", () => {
  test("normalizeGitBaseUrl resolves GitHub default and GHES", () => {
    expect(normalizeGitBaseUrl("github")).toEqual({
      baseUrl: "https://github.com",
      apiBase: "https://api.github.com",
      host: "github.com",
      vaultHosts: ["github.com", "api.github.com"],
    });
    expect(normalizeGitBaseUrl("github", "https://github.com/")).toEqual({
      baseUrl: "https://github.com",
      apiBase: "https://api.github.com",
      host: "github.com",
      vaultHosts: ["github.com", "api.github.com"],
    });
    expect(normalizeGitBaseUrl("github", "git.corp.example.com")).toEqual({
      baseUrl: "https://git.corp.example.com",
      apiBase: "https://git.corp.example.com/api/v3",
      host: "git.corp.example.com",
      vaultHosts: ["git.corp.example.com"],
    });
  });

  test("normalizeGitBaseUrl validates Forgejo URLs and blocks unsafe endpoints", () => {
    expect(normalizeGitBaseUrl("forgejo", "https://git.example.com/")).toEqual({
      baseUrl: "https://git.example.com",
      apiBase: "https://git.example.com/api/v1",
      host: "git.example.com",
      vaultHosts: ["git.example.com"],
    });

    const priv = normalizeGitBaseUrl("forgejo", "http://192.168.1.50:3000/");
    expect(priv).toEqual({
      baseUrl: "http://192.168.1.50:3000",
      apiBase: "http://192.168.1.50:3000/api/v1",
      host: "192.168.1.50",
      vaultHosts: ["192.168.1.50"],
    });

    expect(normalizeGitBaseUrl("forgejo", "")).toHaveProperty("error");
    expect(
      normalizeGitBaseUrl("forgejo", "http://not-https.example.com"),
    ).toHaveProperty("error");
    expect(
      normalizeGitBaseUrl("forgejo", "http://169.254.169.254"),
    ).toHaveProperty("error");
    expect(
      normalizeGitBaseUrl("forgejo", "https://user:token@git.example.com"),
    ).toHaveProperty("error");
    expect(
      normalizeGitBaseUrl("forgejo", "https://git.example.com?q=1"),
    ).toHaveProperty("error");
    expect(
      normalizeGitBaseUrl("forgejo", "http://[fd00:ec2::254]/"),
    ).toHaveProperty("error");
    expect(
      normalizeGitBaseUrl("forgejo", "https://[::ffff:169.254.169.254]/"),
    ).toHaveProperty("error");
    expect(
      normalizeGitBaseUrl("forgejo", "http://127.0.0.1:3000/", {
        allowPrivate: false,
      }),
    ).toHaveProperty("error");
    expect(
      normalizeGitBaseUrl("forgejo", "https://192.168.1.50/", {
        allowPrivate: false,
      }),
    ).toHaveProperty("error");
  });

  test("parseRepoRef parses owner/repo and full URLs and blocks traversal", () => {
    expect(parseRepoRef("BokyApps/BokyBot")).toEqual({
      owner: "BokyApps",
      name: "BokyBot",
    });
    expect(parseRepoRef("BokyApps/BokyBot.git")).toEqual({
      owner: "BokyApps",
      name: "BokyBot",
    });
    expect(parseRepoRef("https://git.example.com/acme/web-app.git")).toEqual({
      host: "git.example.com",
      owner: "acme",
      name: "web-app",
    });
    expect(parseRepoRef("../etc/passwd")).toBeNull();
    expect(parseRepoRef("only-one")).toBeNull();
    expect(parseRepoRef("a/b/c")).toBeNull();
    expect(parseRepoRef("owner/..")).toBeNull();
  });

  test("cloneUrlOf and repoLocalDir produce safe token-free paths", () => {
    expect(cloneUrlOf("https://git.example.com", "acme", "web-app")).toBe(
      "https://git.example.com/acme/web-app.git",
    );

    const ws = "/tmp/boky-ws/bot_123";
    expect(repoLocalDir(ws, "https://git.example.com", "acme", "web-app")).toBe(
      resolve(ws, "repos/git.example.com/acme/web-app"),
    );
    expect(repoLocalDir(ws, "http://localhost:3000", "acme", "web-app")).toBe(
      resolve(ws, "repos/localhost_3000/acme/web-app"),
    );

    expect(() => cloneUrlOf("https://github.com", "..", "repo")).toThrow();
    expect(() =>
      repoLocalDir(ws, "https://github.com", "owner", ".."),
    ).toThrow();
  });
});
