import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { fixtures as f, tools as t } from "../testing/index.ts";
import {
  canonicalJson,
  DEVICE_ARG,
  defineTool,
  hashArgs,
  llmParamsSchema,
  mcpToolName,
  splitDeviceArg,
  supportsPlatform,
  ToolName,
  ToolSpec,
  validateArgs,
} from "./index.ts";

describe("ToolName", () => {
  test("accepts provider-safe names", () => {
    for (const n of [
      "shell",
      "files_read",
      "web_fetch",
      "mcp_github_create_issue",
      "a".repeat(64),
    ]) {
      expect(ToolName.safeParse(n).success).toBe(true);
    }
  });
  test("rejects names providers won't accept or that look like paths", () => {
    for (const n of [
      "files.read",
      "Files",
      "1shell",
      "_x",
      "a-b",
      "",
      "a".repeat(65),
      "shell;rm",
    ]) {
      expect(ToolName.safeParse(n).success).toBe(false);
    }
  });
});

describe("defineTool", () => {
  test("produces specs that round-trip through JSON", () => {
    for (const { spec } of t.all) {
      expect(ToolSpec.parse(JSON.parse(JSON.stringify(spec)))).toEqual(spec);
    }
  });

  test("emits plain JSON Schema with descriptions and required fields", () => {
    expect(t.shell.spec.params).toEqual({
      type: "object",
      properties: {
        command: {
          type: "string",
          minLength: 1,
          description: "The command line to run.",
        },
        cwd: {
          type: "string",
          description: "Working directory. Defaults to the home directory.",
        },
        timeoutMs: { type: "integer", exclusiveMinimum: 0, maximum: 3_600_000 },
      },
      required: ["command"],
      additionalProperties: false,
    });
  });

  test("refuses a params field named device", () => {
    expect(() =>
      defineTool({
        name: "bad",
        description: "x",
        params: z.object({ device: z.string() }),
        targetable: true,
        risk: "read",
      }),
    ).toThrow();
  });

  test("refuses params it can't express as JSON Schema", () => {
    expect(() =>
      defineTool({
        name: "bad",
        description: "x",
        params: z.object({ when: z.date() }),
        targetable: false,
        risk: "read",
      }),
    ).toThrow();
  });
});

describe("ToolSpec", () => {
  const base = { name: "x", description: "x", targetable: false, risk: "read" };

  test("params must be an object schema", () => {
    expect(
      ToolSpec.safeParse({ ...base, params: { type: "string" } }).success,
    ).toBe(false);
    expect(
      ToolSpec.safeParse({ ...base, params: { type: "object" } }).success,
    ).toBe(false);
  });

  test("params must compile", () => {
    const params = { type: "object", properties: { a: { type: "nonsense" } } };
    expect(ToolSpec.safeParse({ ...base, params }).success).toBe(false);
  });

  test("params can't pull in remote schemas", () => {
    const params = {
      type: "object",
      properties: { a: { $ref: "https://example.com/schema.json" } },
    };
    expect(ToolSpec.safeParse({ ...base, params }).success).toBe(false);
  });

  test("params are size-capped", () => {
    const properties = Object.fromEntries(
      Array.from({ length: 2000 }, (_, i) => [
        `p${i}`,
        { type: "string", description: "x".repeat(20) },
      ]),
    );
    expect(
      ToolSpec.safeParse({ ...base, params: { type: "object", properties } })
        .success,
    ).toBe(false);
  });

  test("unknown risk levels are rejected", () => {
    expect(ToolSpec.safeParse({ ...t.shell.spec, risk: "none" }).success).toBe(
      false,
    );
  });

  test("platforms", () => {
    expect(supportsPlatform(t.shell.spec, "windows")).toBe(true);
    expect(supportsPlatform(t.launchctl.spec, "darwin")).toBe(true);
    expect(supportsPlatform(t.launchctl.spec, "linux")).toBe(false);
    expect(ToolSpec.safeParse({ ...t.shell.spec, platforms: [] }).success).toBe(
      false,
    );
  });
});

describe("device targeting", () => {
  test("targetable tools get an optional device arg, limited to the given devices", () => {
    const schema = llmParamsSchema(t.filesList.spec, ["VM", "Sarel's PC"]) as {
      properties: Record<string, { enum?: string[] }>;
      required: string[];
    };
    expect(schema.properties[DEVICE_ARG]?.enum).toEqual(["VM", "Sarel's PC"]);
    expect(schema.required).not.toContain(DEVICE_ARG);
  });

  test("Hub-side tools get no device arg", () => {
    expect(llmParamsSchema(t.webFetch.spec, ["VM"])).toEqual(
      t.webFetch.spec.params,
    );
  });

  test("llmParamsSchema doesn't mutate the spec", () => {
    const before = JSON.stringify(t.filesList.spec);
    llmParamsSchema(t.filesList.spec, ["VM"]);
    expect(JSON.stringify(t.filesList.spec)).toBe(before);
  });

  test("splitDeviceArg", () => {
    expect(
      splitDeviceArg(t.filesList.spec, { path: "~", device: "VM" }),
    ).toEqual({
      device: "VM",
      args: { path: "~" },
    });
    // A non-string device is dropped, not coerced.
    expect(
      splitDeviceArg(t.filesList.spec, { path: "~", device: { id: "dev_x" } })
        .device,
    ).toBeUndefined();
    // Hub-side tools keep everything as args, so `device` then fails validation.
    const hub = splitDeviceArg(t.webFetch.spec, {
      url: "https://x.dev",
      device: "VM",
    });
    expect(hub.device).toBeUndefined();
    expect(validateArgs(t.webFetch.spec, hub.args).ok).toBe(false);
  });
});

describe("validateArgs", () => {
  test("accepts valid args", () => {
    expect(validateArgs(t.shell.spec, { command: "ls -la" })).toEqual({
      ok: true,
      args: { command: "ls -la" },
    });
  });

  test("rejects wrong types, missing and unknown args", () => {
    for (const args of [
      { command: 42 },
      {},
      { command: "ls", sudo: true },
      null,
      "ls",
      [{ command: "ls" }],
    ]) {
      expect(validateArgs(t.shell.spec, args).ok).toBe(false);
    }
  });

  test("reports paths", () => {
    const r = validateArgs(t.filesWrite.spec, { path: "a" });
    expect(!r.ok && r.issues.map((i) => i.path)).toEqual(["content"]);
  });

  test("works on a spec that arrived over the wire", () => {
    const wire = ToolSpec.parse(JSON.parse(JSON.stringify(t.shell.spec)));
    expect(validateArgs(wire, { command: "pwd" }).ok).toBe(true);
    expect(validateArgs(wire, { command: "" }).ok).toBe(false);
  });
});

describe("egress", () => {
  test("defaults to false and is set for tools that send data out", () => {
    expect(t.filesList.spec.egress).toBe(false);
    expect(t.webFetch.spec.egress).toBe(true);
  });
});

describe("args hashing", () => {
  test("canonical JSON sorts keys at every level and drops undefined", () => {
    expect(canonicalJson({ b: 1, a: [{ d: 2, c: "x" }], u: undefined })).toBe(
      '{"a":[{"c":"x","d":2}],"b":1}',
    );
  });

  test("the hash ignores key order but nothing else", async () => {
    const a = await hashArgs({ path: "~/x", content: "hi" });
    expect(await hashArgs({ content: "hi", path: "~/x" })).toBe(a);
    expect(await hashArgs({ path: "~/x", content: "hi " })).not.toBe(a);
    expect(
      await hashArgs({ path: "~/x", content: "hi", force: true }),
    ).not.toBe(a);
  });

  test("the approval fixture is bound to its args", async () => {
    expect(await hashArgs(f.approval.args)).toBe(f.approval.argsHash);
  });
});

describe("mcpToolName (H-45)", () => {
  test("namespaces a server's tool, so it can never take a built-in's name", () => {
    expect(mcpToolName("github", "create_issue")).toBe(
      "mcp_github_create_issue",
    );
    expect(mcpToolName("fs", "Read-File.v2")).toBe("mcp_fs_read_file_v2");
    expect(mcpToolName("shell", "x")).toBe("mcp_shell_x");
  });
  test("refuses a bad server name, an empty result or an over-long one", () => {
    expect(mcpToolName("Git_Hub", "x")).toBeNull();
    expect(mcpToolName("a_b", "x")).toBeNull();
    expect(mcpToolName("fs", "---")).toBeNull();
    expect(mcpToolName("fs", "x".repeat(60))).toBeNull();
  });
});
