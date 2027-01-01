import { describe, expect, test } from "bun:test";
import type { z } from "zod";
import { fixtures as f } from "../testing/index.ts";
import {
  Approval,
  ApprovalMode,
  ApprovalScope,
  AttachmentMediaType,
  approvalPolicy,
  Bot,
  BotBrain,
  BotPermissionGrant,
  brainId,
  Conversation,
  DEFAULT_APPROVAL_MODE,
  Device,
  DeviceId,
  DevicePolicy,
  defaultDevicePolicy,
  GCP_PROJECT_ID_RE,
  GcpProjectId,
  isGoogleMcpCatalogue,
  MAX_GROUP_BOTS,
  MCP_CATALOGUE_SLUGS,
  McpCatalogueEntry,
  McpCatalogueId,
  McpConnectorAddParams,
  McpConnectorView,
  McpSignInParams,
  Message,
  MessageReply,
  modeSafetyPreset,
  newId,
  normalizeApprovalMode,
  normalizeBrain,
  Provider,
  policyMode,
  Run,
  SafetyPreset,
  safetyPresetMode,
  safetyPresetPolicy,
  sandboxPathRefusal,
  TraceStep,
  TrustSource,
  User,
  UserId,
} from "./index.ts";

const roundTrip = <S extends z.ZodType>(schema: S, value: unknown) =>
  schema.parse(JSON.parse(JSON.stringify(value)));

test("a message can carry a bounded quote and the original id", () => {
  const replyTo = {
    messageId: f.answer.id,
    role: "assistant" as const,
    text: "x".repeat(240),
    hasAttachments: true,
  };
  const message = { ...f.userMessage, replyToMessageId: f.answer.id, replyTo };
  expect(roundTrip(Message, message)).toEqual(message);
  expect(
    Message.safeParse({ ...message, replyToMessageId: f.boss.id }).success,
  ).toBe(false);
  for (const invalid of [
    { messageId: "bad" },
    { role: "tool" },
    { text: "x".repeat(241) },
    { hasAttachments: "yes" },
  ]) {
    expect(MessageReply.safeParse({ ...replyTo, ...invalid }).success).toBe(
      false,
    );
  }
});

describe("domain round-trips", () => {
  const cases: [string, z.ZodType, unknown][] = [
    ["User", User, f.owner],
    ["User (member)", User, f.member],
    ["Device (online)", Device, f.vm],
    ["Device (offline)", Device, f.phone],
    ["Provider", Provider, f.provider],
    ["Bot", Bot, f.boss],
    ["Conversation", Conversation, f.conversation],
    ["Message (user)", Message, f.userMessage],
    ["Message (assistant)", Message, f.answer],
    ["Run", Run, f.run],
    ["Approval", Approval, f.approval],
    ...f.traceSteps.map((s): [string, z.ZodType, unknown] => [
      `TraceStep ${s.kind}`,
      TraceStep,
      s,
    ]),
  ];
  for (const [label, schema, value] of cases) {
    test(label, () => expect(roundTrip(schema, value)).toEqual(value));
  }
});

describe("every user-owned entity has a userId", () => {
  const owned = { Device, Provider, Bot, Conversation, Message, Run, Approval };
  for (const [label, schema] of Object.entries(owned)) {
    test(label, () => expect(Object.keys(schema.shape)).toContain("userId"));
  }
  test("TraceStep (every variant)", () => {
    for (const option of TraceStep.options)
      expect(Object.keys(option.shape)).toContain("userId");
  });
});

describe("ids", () => {
  test("newId produces ids its schema accepts", () => {
    expect(UserId.parse(newId("user"))).toMatch(/^usr_[0-9a-z]{26}$/);
    expect(DeviceId.safeParse(newId("device")).success).toBe(true);
  });
  test("ids are unique", () => {
    const seen = new Set(Array.from({ length: 1000 }, () => newId("run")));
    expect(seen.size).toBe(1000);
  });
  test("a device id is not a user id", () => {
    expect(UserId.safeParse(f.ids.pc).success).toBe(false);
    expect(DeviceId.safeParse(f.ids.owner).success).toBe(false);
  });
  test("rejects malformed ids", () => {
    for (const bad of [
      "usr_",
      "usr_abc",
      "usr_abc-def-ghi",
      "usr_../../etc",
      "USR_abcdefgh",
      ` usr_abcdefgh`,
    ]) {
      expect(UserId.safeParse(bad).success).toBe(false);
    }
  });
});

describe("defaults", () => {
  test("device policy defaults to read-only auto", () => {
    const { policy, ...rest } = f.vm;
    const parsed = Device.parse(rest);
    expect(parsed.policy).toEqual({
      read: "auto",
      write: "ask",
      exec: "ask",
      destructive: "ask",
      autoWhenTainted: [],
    });
  });
  test("default policy objects are never shared", () => {
    const a = defaultDevicePolicy();
    a.autoWhenTainted.push("exec");
    a.exec = "auto";
    expect(defaultDevicePolicy()).toEqual({
      read: "auto",
      write: "ask",
      exec: "ask",
      destructive: "ask",
      autoWhenTainted: [],
    });
  });
  test("manual is the paired-device default, and each mode reads back as itself", () => {
    expect(approvalPolicy("paranoid")).toEqual(defaultDevicePolicy());
    for (const m of ApprovalMode.options) {
      expect(policyMode(approvalPolicy(m))).toBe(m);
      expect(policyMode(DevicePolicy.parse(approvalPolicy(m)))).toBe(m);
    }
    expect(policyMode({ ...approvalPolicy("auto"), exec: "ask" })).toBe(
      "custom",
    );
  });
  test("auto still sends a destructive call to Boss, and only yolo skips taint", () => {
    expect(approvalPolicy("auto").destructive).toBe("ask");
    expect(approvalPolicy("auto").autoWhenTainted).toEqual([]);
    expect(approvalPolicy("paranoid").autoWhenTainted).toEqual([]);
    expect(approvalPolicy("yolo").autoWhenTainted).toContain("exec");
  });
  test("runs start untainted", () => {
    const { tainted, ...rest } = f.run;
    expect(Run.parse(rest).tainted).toBe(false);
  });
  test("bots are personal by default", () => {
    const { visibility, ...rest } = f.boss;
    expect(Bot.parse(rest).visibility).toBe("personal");
  });
  test("a bot's sandbox defaults to sandboxed, never host (SB-02, INV-26)", () => {
    const { sandbox, ...rest } = f.boss;
    expect(sandbox).toEqual({ mode: "sandboxed" });
    expect(Bot.parse(rest).sandbox).toEqual({ mode: "sandboxed" });
    expect(Bot.safeParse({ ...rest, sandbox: { mode: "bogus" } }).success).toBe(
      false,
    );
  });
  test("a scoped sandbox carries its host folders and fills an empty list", () => {
    const scoped = Bot.parse({
      ...f.boss,
      sandbox: {
        mode: "scoped",
        paths: [{ device: f.ids.vm, path: "/srv/projects", ro: false }],
      },
    });
    expect(scoped.sandbox).toEqual({
      mode: "scoped",
      paths: [{ device: f.ids.vm, path: "/srv/projects", ro: false }],
    });
    expect(
      Bot.parse({ ...f.boss, sandbox: { mode: "scoped" } }).sandbox,
    ).toEqual({ mode: "scoped", paths: [] });
  });
});

describe("sandboxPathRefusal (SB-02)", () => {
  const ctx = {
    home: "/var/lib/bokynode",
    nodeHome: "/opt/bokynode/state",
    hubDataDir: "/srv/bokybot/data",
  };
  test("a project folder, a vault inside a home and a folder beside the Hub's data may be mounted", () => {
    for (const ok of [
      "/srv/projects",
      "/srv/projects/",
      "/var/lib/bokynode/projects",
      "/home/alex/projects",
      "/Users/sarel/Documents/vault",
      "/srv/bokybot/backups",
      "/mnt/data",
      "/srv/proc",
      "/srv/dev/app",
      "/private/tmp/work",
    ]) {
      expect([ok, sandboxPathRefusal(ok, ctx)]).toEqual([ok, null]);
    }
  });
  test("each deny-listed folder, its parents and what sits inside it are refused, and the reason never holds the path", () => {
    for (const bad of [
      // relative, dotted or with a control character
      "srv/projects",
      "~/projects",
      "/srv/projects/../../etc",
      "/srv/./projects",
      "/srv/pro\njects",
      // `/`, $HOME and every parent of it, the reported one and the usual ones
      "/",
      "//",
      "/var",
      "/var/lib",
      "/var/lib/bokynode",
      "/home",
      "/home/alex",
      "/HOME/Sarel/",
      "/Users/sarel",
      "/root",
      // ~/.ssh, anyone's, and what it holds
      "/home/alex/.ssh",
      "/home/alex/.SSH/id_ed25519",
      "/srv/git/.ssh",
      // /etc
      "/etc",
      "/etc/sudoers.d",
      // the Docker socket, rootful and rootless, and Docker's data (the Hub's volume)
      "/run",
      "/run/docker.sock",
      "/run/user/1000",
      "/var/run/docker.sock",
      "/home/alex/.docker/run/docker.sock",
      "/var/lib/docker/volumes/hub-data",
      "/home/alex/.local/share/docker",
      // the node's config and state dir, the default and the configured one
      "/home/alex/.config",
      "/home/alex/.config/bokybot-node",
      "/var/lib/bokynode/.config/bokybot-node/key",
      "/opt/bokynode",
      "/opt/bokynode/state/mcp.json",
      // the Hub's data dir, and what contains it
      "/srv/bokybot",
      "/srv/bokybot/data",
      "/srv/bokybot/data/vault.key",
      // the kernel's views: /proc/<pid>/root re-roots to any path, /sys and /dev are devices
      "/proc",
      "/proc/1/root",
      "/proc/self/root/etc",
      "/sys",
      "/dev",
      "/dev/sda",
      // macOS: realpath turns /etc and /var into /private/etc and /private/var
      "/private",
      "/private/etc",
      "/private/var/run/docker.sock",
      "/var/root",
      "/private/var/root",
      "/private/var/root/.ssh",
      // snap Docker's data, and Podman's (rootful and rootless)
      "/var/snap/docker",
      "/var/lib/containers/storage",
      "/home/alex/.local/share/containers",
    ]) {
      const why = sandboxPathRefusal(bad, ctx);
      expect([bad, typeof why]).toEqual([bad, "string"]);
      expect(why).not.toContain(bad.replace(/\/+$/, "") || "/x");
    }
  });
  test("without a reported home, the usual homes still count, and a Windows-style home refuses nothing extra", () => {
    expect(sandboxPathRefusal("/home/bob")).not.toBeNull();
    expect(sandboxPathRefusal("/srv/projects")).toBeNull();
    expect(
      sandboxPathRefusal("/srv/projects", { home: "C:\\Users\\bob" }),
    ).toBeNull();
  });
});

describe("safety presets (DA-08)", () => {
  test("each preset is a named device policy its own mode reads back as", () => {
    expect(safetyPresetPolicy("cautious")).toEqual(defaultDevicePolicy());
    expect(safetyPresetPolicy("balanced")).toEqual(approvalPolicy("auto"));
    expect(safetyPresetPolicy("full_access")).toEqual(approvalPolicy("yolo"));
  });
  test("full access is the only preset that runs everything, cautious the strictest", () => {
    expect(safetyPresetPolicy("full_access").destructive).toBe("auto");
    expect(safetyPresetPolicy("balanced").destructive).toBe("ask");
    expect(safetyPresetPolicy("cautious").destructive).toBe("ask");
    expect(safetyPresetPolicy("cautious").exec).toBe("ask");
    expect(safetyPresetPolicy("balanced").exec).toBe("auto");
  });
  test("an unknown preset name is rejected", () => {
    expect(SafetyPreset.safeParse("safe").success).toBe(false);
    expect(SafetyPreset.safeParse("full_access").success).toBe(true);
  });
  test("a bot may carry a preset and still round-trips", () => {
    const bot = { ...f.boss, safetyPreset: "cautious" };
    expect(Bot.parse(JSON.parse(JSON.stringify(bot))).safetyPreset).toBe(
      "cautious",
    );
  });
});

describe("limits", () => {
  test("rejects oversized message text", () => {
    expect(
      Message.safeParse({ ...f.answer, text: "x".repeat(64_001) }).success,
    ).toBe(false);
  });
  test("rejects non-http provider URLs", () => {
    expect(
      Provider.safeParse({ ...f.provider, baseUrl: "file:///etc/passwd" })
        .success,
    ).toBe(false);
  });
  test("a conversation holds at most MAX_GROUP_BOTS participants", () => {
    // The runtime cap is MAX_GROUP_BOTS, so the schema must refuse a ninth up front
    // rather than accept it here and fail later with a confusing error (review 90 #1).
    const ids = (n: number) =>
      Array.from({ length: n }, (_, i) => `bot_${String(i).padStart(6, "0")}`);
    expect(
      Conversation.safeParse({
        ...f.conversation,
        participantBotIds: ids(MAX_GROUP_BOTS),
      }).success,
    ).toBe(true);
    expect(
      Conversation.safeParse({
        ...f.conversation,
        participantBotIds: ids(MAX_GROUP_BOTS + 1),
      }).success,
    ).toBe(false);
  });
  test("OB-62: a message may carry a context divider, and an unknown kind is refused", () => {
    const divider = {
      ...f.answer,
      role: "system",
      text: "",
      boundary: { kind: "restart", label: "Boss restarted" },
    };
    expect(Message.parse(JSON.parse(JSON.stringify(divider))).boundary).toEqual(
      { kind: "restart", label: "Boss restarted" },
    );
    expect(
      Message.safeParse({
        ...divider,
        boundary: { kind: "forged", label: "x" },
      }).success,
    ).toBe(false);
    expect(
      Message.safeParse({
        ...divider,
        boundary: { kind: "brain", label: "x".repeat(201) },
      }).success,
    ).toBe(false);
  });
  test("unknown fields are stripped, not passed through", () => {
    const parsed = User.parse({ ...f.owner, isAdmin: true }) as Record<
      string,
      unknown
    >;
    expect(parsed.isAdmin).toBeUndefined();
  });
});

describe("DF-60 a DF-32 runtime brain names its harness account", () => {
  test("without accountId it is refused by name; with one it reads as that account's harness brain, not the default one", () => {
    const missing = BotBrain.safeParse({ kind: "runtime", runtimeId: "codex" });
    expect(missing.error?.issues).toEqual([
      expect.objectContaining({
        path: ["accountId"],
        message: "accountId: a runtime brain names its harness account",
      }),
    ]);
    const brain = BotBrain.parse({
      kind: "runtime",
      runtimeId: "codex",
      accountId: "work",
      model: "gpt-5.5",
    });
    expect(normalizeBrain(brain)).toEqual({
      kind: "harness",
      runtimeId: "codex",
      accountId: "work",
      model: "gpt-5.5",
    });
    expect(brainId(brain)).toBe("harness:codex:work");
    expect(
      BotBrain.safeParse({ kind: "runtime", runtimeId: "codex", accountId: "" })
        .success,
    ).toBe(false);
  });
});

describe("RA-25 a screen-control approval scope", () => {
  test("the new scope validates and the old ones are unchanged", () => {
    expect(ApprovalScope.parse("once")).toBe("once");
    expect(ApprovalScope.parse("always_device")).toBe("always_device");
    expect(ApprovalScope.parse("screen_session")).toBe("screen_session");
    expect(ApprovalScope.safeParse("always").success).toBe(false);
  });
});

describe("OB-47 protocol compatibility", () => {
  // A deployed client parses events with the enum it was built with. An added value makes
  // Zod reject the whole event, so the client drops it and reconnects: never widen these
  // outside a protocol break, whatever a feature needs (Sol's OB-47 fix round).
  test("the trust and attachment-media enums keep the values old clients parse", () => {
    expect(TrustSource.options).toEqual([
      "user",
      "hub",
      "model",
      "web",
      "file",
      "shell",
      "email",
      "screen",
      "mcp",
      "skill",
      "memory",
      "node_info",
      "other_user",
      "shared_bot",
    ]);
    expect(AttachmentMediaType.options).toEqual([
      "image/png",
      "image/jpeg",
      "image/webp",
      "image/gif",
      "audio/mpeg",
      "audio/wav",
      "audio/ogg",
      "audio/webm",
      "audio/mp4",
      "audio/aac",
      "video/mp4",
      "video/webm",
      "application/pdf",
      "application/zip",
      "application/octet-stream",
    ]);
  });
});

describe("the three approval modes (decisions.md 2026-12-16)", () => {
  test("are paranoid, auto and yolo, with auto the default", () => {
    expect(ApprovalMode.options).toEqual(["paranoid", "auto", "yolo"]);
    expect(DEFAULT_APPROVAL_MODE).toBe("auto");
  });

  test("legacy names map to the mode they now stand for; unknown names don't", () => {
    const cases: [string, string | undefined][] = [
      ["manual", "paranoid"],
      ["cautious", "paranoid"],
      ["ask", "paranoid"],
      ["smart", "auto"],
      ["off", "yolo"],
      ["bypass", "yolo"],
      [" Smart ", "auto"],
      ["YOLO", "yolo"],
      ["paranoid", "paranoid"],
      ["auto", "auto"],
      ["custom", undefined],
      ["toString", undefined],
      ["__proto__", undefined],
      ["", undefined],
    ];
    for (const [raw, mode] of cases) {
      expect(normalizeApprovalMode(raw)).toBe(mode as never);
    }
  });

  test("a stored user with a legacy mode parses as the new one", () => {
    expect(User.parse({ ...f.owner, approvalMode: "smart" }).approvalMode).toBe(
      "auto",
    );
    expect(
      User.parse({ ...f.owner, approvalMode: "manual" }).approvalMode,
    ).toBe("paranoid");
    expect(
      User.safeParse({ ...f.owner, approvalMode: "sometimes" }).success,
    ).toBe(false);
  });

  test("each mode's policy: paranoid asks, auto sends to Boss, yolo runs everything", () => {
    expect(approvalPolicy("paranoid")).toEqual(defaultDevicePolicy());
    expect(approvalPolicy("paranoid").judge).toBeUndefined();
    expect(approvalPolicy("auto")).toEqual({
      read: "auto",
      write: "auto",
      exec: "auto",
      destructive: "ask",
      autoWhenTainted: [],
      judge: true,
    });
    expect(approvalPolicy("yolo").destructive).toBe("auto");
    expect([...approvalPolicy("yolo").autoWhenTainted].sort()).toEqual([
      "destructive",
      "exec",
      "write",
    ]);
  });

  test("bot presets keep their wire names and map to the three modes", () => {
    expect(SafetyPreset.options.map(safetyPresetMode)).toEqual([
      "paranoid",
      "auto",
      "yolo",
    ]);
    for (const m of ApprovalMode.options) {
      expect(safetyPresetMode(modeSafetyPreset(m))).toBe(m);
    }
  });

  test("an approval carries Boss's reason, up to 1000 characters, and older rows parse without one", () => {
    const base = roundTrip(Approval, f.approval);
    expect(base.bossReason).toBeUndefined();
    const reason = "This deletes your only backup of the photos folder.";
    expect(
      roundTrip(Approval, { ...f.approval, bossReason: reason }).bossReason,
    ).toBe(reason);
    expect(
      Approval.safeParse({ ...f.approval, bossReason: "x".repeat(1001) })
        .success,
    ).toBe(false);
  });

  test("ApprovalScope includes permanent and task alongside existing scopes", () => {
    expect(ApprovalScope.options).toEqual([
      "once",
      "always_device",
      "screen_session",
      "permanent",
      "task",
    ]);
    for (const s of ApprovalScope.options) {
      expect(ApprovalScope.parse(s)).toBe(s);
    }
    expect(ApprovalScope.safeParse("forever").success).toBe(false);
  });

  test("BotPermissionGrant round-trips all three variants and attaches to Approval", () => {
    const taskId = newId("task");
    const accountId = newId("gitAccount");
    const variants: BotPermissionGrant[] = [
      {
        kind: "device",
        botId: f.boss.id,
        botName: f.boss.name,
        taskId,
        justification: "Check nginx logs on the server.",
        deviceId: f.vm.id,
        deviceName: f.vm.name,
        forTool: "shell",
        deviceOnline: true,
      },
      {
        kind: "tool",
        botId: f.boss.id,
        botName: f.boss.name,
        justification: "Need web search to verify docs.",
        tool: "web_fetch",
        toolSummary: "Fetch a web page by URL.",
      },
      {
        kind: "repo",
        botId: f.boss.id,
        botName: f.boss.name,
        taskId,
        accountId,
        provider: "github",
        baseUrl: "https://github.com",
        owner: "acme",
        name: "webapp",
        defaultBranch: "main",
        permission: "branch_pr",
        previousPermission: "read",
      },
    ];
    for (const grant of variants) {
      expect(roundTrip(BotPermissionGrant, grant)).toEqual(grant);
      const { deviceId: _unused, ...baseApproval } = f.approval;
      const approval = {
        ...baseApproval,
        permissionGrant: grant,
        scope: "task" as const,
      };
      const parsed = roundTrip(Approval, approval);
      expect(parsed.permissionGrant).toEqual(grant);
      expect(parsed.deviceId).toBeUndefined();
    }
    expect(
      BotPermissionGrant.safeParse({
        ...variants[0],
        justification: "x".repeat(301),
      }).success,
    ).toBe(false);
    expect(
      BotPermissionGrant.safeParse({
        ...variants[1],
        toolSummary: "x".repeat(241),
      }).success,
    ).toBe(false);
    expect(
      BotPermissionGrant.safeParse({
        ...variants[2],
        owner: "../etc",
      }).success,
    ).toBe(false);
  });
});

describe("Google Colab MCP protocol schema and GcpProjectId validation", () => {
  test("recognizes google_colab catalogue preset and fixed gcolab slug", () => {
    expect(McpCatalogueId.parse("google_colab")).toBe("google_colab");
    expect(MCP_CATALOGUE_SLUGS.google_colab).toBe("gcolab");
    expect(isGoogleMcpCatalogue("google_colab")).toBe(true);
  });

  test("GcpProjectId accepts valid GCP project IDs and rejects invalid or header-injecting values", () => {
    for (const ok of [
      "a12345",
      "my-colab-project",
      "colab-gpu-2027",
      `p${"a1-".repeat(9)}a1`,
    ]) {
      expect(GCP_PROJECT_ID_RE.test(ok)).toBe(true);
      expect(GcpProjectId.parse(`  ${ok}  `)).toBe(ok);
    }

    for (const bad of [
      "",
      "short",
      "My-Upper-Project",
      "1starts-with-digit",
      "-leading-hyphen",
      "trailing-hyphen-",
      "has spaces-123",
      "has_underscore",
      "valid-proj\r\nX-Evil: 1",
      "valid-proj\nInjected: yes",
      `a${"b".repeat(30)}`,
    ]) {
      expect(GCP_PROJECT_ID_RE.test(bad)).toBe(false);
      expect(GcpProjectId.safeParse(bad).success).toBe(false);
    }
  });

  test("MCP connector params and views accept optional validated quotaProject (and null to clear on signIn)", () => {
    expect(
      McpConnectorAddParams.parse({
        catalogue: "google_colab",
        address: "https://colaboratory.googleapis.com/mcp",
        clientId: "123.apps.googleusercontent.com",
        clientSecret: "sec-value",
        quotaProject: "my-colab-proj",
      }).quotaProject,
    ).toBe("my-colab-proj");

    expect(
      McpSignInParams.parse({
        id: newId("connector"),
        quotaProject: null,
      }).quotaProject,
    ).toBeNull();

    expect(
      McpSignInParams.safeParse({
        catalogue: "google_colab",
        quotaProject: "bad\r\nHeader: 1",
      }).success,
    ).toBe(false);

    const view = McpConnectorView.parse({
      id: newId("connector"),
      catalogueId: "google_colab",
      name: "Google Colab",
      address: "https://colaboratory.googleapis.com/mcp",
      toolCount: 10,
      status: "connected",
      clientId: "123.apps.googleusercontent.com",
      hasClientSecret: true,
      quotaProject: "my-colab-proj",
      createdAt: 1,
      updatedAt: 1,
    });
    expect(view.quotaProject).toBe("my-colab-proj");

    const entry = McpCatalogueEntry.parse({
      id: "google_colab",
      name: "Google Colab",
      icon: "🟠",
      blurb: "Run Python on Colab GPUs.",
      defaultAddress: "https://colaboratory.googleapis.com/mcp",
      addressLabel: "Google Colab MCP endpoint",
      tokenLabel: "OAuth Client Secret",
      tokenRequired: false,
      quotaProject: true,
    });
    expect(entry.quotaProject).toBe(true);
  });
});
