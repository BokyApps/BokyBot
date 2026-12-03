import { describe, expect, test } from "bun:test";
import { CliProxyConfigError, cliProxyConfigYaml } from "./proxy-config.ts";

const base = {
  host: "127.0.0.1",
  port: 18317,
  authDir: "/data/runtimes/cliproxy/auths",
  accessKey: "a".repeat(64),
  managementKey: "b".repeat(64),
};

describe("OB-25 CLIProxyAPI config", () => {
  test("pins loopback, local-only management, affinity and no cloaking", () => {
    const yaml = cliProxyConfigYaml(base);
    for (const line of [
      'host: "127.0.0.1"',
      "port: 18317",
      "allow-remote: false",
      "disable-control-panel: true",
      'strategy: "round-robin"',
      "session-affinity: true",
      "disable-claude-cloak-mode: true",
      "request-log: false",
      "logging-to-file: false",
    ])
      expect(yaml).toContain(line);
  });

  test("never listens beyond this machine", () => {
    for (const host of ["0.0.0.0", "", "::", "192.168.1.10", "localhost"])
      expect(() => cliProxyConfigYaml({ ...base, host })).toThrow(
        CliProxyConfigError,
      );
  });

  test("refuses weak, equal or injected keys and paths", () => {
    expect(() => cliProxyConfigYaml({ ...base, accessKey: "short" })).toThrow();
    expect(() =>
      cliProxyConfigYaml({ ...base, managementKey: base.accessKey }),
    ).toThrow();
    expect(() =>
      cliProxyConfigYaml({ ...base, accessKey: `${"a".repeat(63)}\n` }),
    ).toThrow();
    expect(() => cliProxyConfigYaml({ ...base, authDir: "auths" })).toThrow();
  });

  test("a path with YAML syntax stays one quoted value", () => {
    const yaml = cliProxyConfigYaml({
      ...base,
      authDir: '/data/x"\nmanagement:\n  allow-remote: true',
    });
    const keys = yaml
      .split("\n")
      .filter((l) => l.trimStart().startsWith("allow-remote:"));
    expect(keys).toEqual(["  allow-remote: false"]);
    expect(yaml).toContain(
      'auth-dir: "/data/x\\"\\nmanagement:\\n  allow-remote: true"',
    );
  });
});
