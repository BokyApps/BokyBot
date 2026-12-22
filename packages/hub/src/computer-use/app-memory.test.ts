import { describe, expect, test } from "bun:test";
import { wikiTextProblem } from "../memory/wiki/scan.ts";
import {
  APP_MEMORY_CODE_FENCE,
  APP_MEMORY_WIKI_FOLDER,
  AppAnchorSchema,
  type AppMuscleMemory,
  AppMuscleMemorySchema,
  appMemoryWikiSlug,
  formatAppMuscleMemoryMarkdown,
  isProfileGeometryMatch,
  parseAppMuscleMemory,
  resolveAnchorToScreen,
} from "./app-memory.ts";

const SAMPLE_PROFILE: AppMuscleMemory = {
  appId: "org.example.editor",
  displayName: "Vector Studio",
  launchCommand: ["vector-studio", "--new-window"],
  canonicalState: "maximize",
  displaySize: { width: 1920, height: 1080, scale: 1 },
  windowSize: { width: 1920, height: 1040 },
  hotkeys: {
    new_document: ["ctrl", "n"],
    save: ["ctrl", "s"],
    undo: ["ctrl", "z"],
  },
  anchors: {
    canvas_center: { rx: 0.5, ry: 0.52, label: "Main document canvas" },
    tool_primary: { dx: 24, dy: 96, label: "First left-rail tool" },
    export_button: { rx: 1, dx: -36, ry: 0, dy: 28, label: "Top-right export" },
  },
  verifyHint: "Confirm top toolbar and active document tab are visible.",
  updatedAt: "2026-12-22T12:00:00Z",
};

describe("AppMuscleMemorySchema", () => {
  test("validates a complete profile and defaults hotkeys/anchors to empty objects", () => {
    expect(AppMuscleMemorySchema.parse(SAMPLE_PROFILE)).toEqual(SAMPLE_PROFILE);

    const minimal = AppMuscleMemorySchema.parse({
      appId: "notes-app",
      displayName: "Notes",
      canonicalState: "windowed",
      updatedAt: "2026-12-22",
    });
    expect(minimal.hotkeys).toEqual({});
    expect(minimal.anchors).toEqual({});
    expect(APP_MEMORY_WIKI_FOLDER).toBe("Systems");
  });

  test("rejects invalid canonicalState, out-of-range relative coords, and half-defined anchors", () => {
    expect(
      AppMuscleMemorySchema.safeParse({
        ...SAMPLE_PROFILE,
        canonicalState: "minimized",
      }).success,
    ).toBe(false);

    expect(AppAnchorSchema.safeParse({ rx: 1.2, ry: 0.5 }).success).toBe(false);
    expect(AppAnchorSchema.safeParse({ rx: -0.1, ry: 0.5 }).success).toBe(
      false,
    );
    expect(AppAnchorSchema.safeParse({ rx: 0.5 }).success).toBe(false);
    expect(AppAnchorSchema.safeParse({ dy: 20 }).success).toBe(false);
    expect(AppAnchorSchema.safeParse({}).success).toBe(false);
  });

  test("derives stable lowercase wiki slugs", () => {
    expect(appMemoryWikiSlug("org.example.Editor_2")).toBe(
      "app-ui-org-example-editor-2",
    );
    expect(appMemoryWikiSlug("   !!!  ")).toBe("app-ui-app");
  });
});

describe("formatAppMuscleMemoryMarkdown and parseAppMuscleMemory", () => {
  test("round-trips a profile losslessly through wiki Markdown and passes wiki safety scan", () => {
    const md = formatAppMuscleMemoryMarkdown(SAMPLE_PROFILE);
    expect(md).toContain("# Vector Studio — App UI Profile");
    expect(md).toContain("## Overview");
    expect(md).toContain("## Hotkeys");
    expect(md).toContain("## Anchors");
    expect(md).toContain("## Verification");
    expect(md).toContain(`\`\`\`${APP_MEMORY_CODE_FENCE}`);
    expect(wikiTextProblem(md)).toBeNull();

    const parsed = parseAppMuscleMemory(md);
    expect(parsed).toEqual(SAMPLE_PROFILE);
  });

  test("safely escapes backticks in profile strings so Markdown fences cannot break out", () => {
    const hostile: AppMuscleMemory = {
      ...SAMPLE_PROFILE,
      verifyHint: "Look for ```json breakout``` in title",
    };
    const md = formatAppMuscleMemoryMarkdown(hostile);
    expect(parseAppMuscleMemory(md)).toEqual(hostile);
  });

  test("parses fallback ```json fences, CRLF line endings, and raw JSON, and returns null on invalid input", () => {
    const jsonFence = [
      "# Notes",
      "",
      "Some prose",
      "",
      "```json",
      JSON.stringify(SAMPLE_PROFILE),
      "```",
    ].join("\r\n");
    expect(parseAppMuscleMemory(jsonFence)).toEqual(SAMPLE_PROFILE);
    expect(parseAppMuscleMemory(JSON.stringify(SAMPLE_PROFILE))).toEqual(
      SAMPLE_PROFILE,
    );

    expect(parseAppMuscleMemory("# Empty page\nNo profile here.")).toBeNull();
    expect(
      parseAppMuscleMemory("```app-muscle-memory\n{not valid json}\n```"),
    ).toBeNull();
    expect(
      parseAppMuscleMemory('```json\n{"appId": "only-id-missing-fields"}\n```'),
    ).toBeNull();
  });
});

describe("resolveAnchorToScreen", () => {
  const bounds = { x: 100, y: 40, width: 1000, height: 800 };

  test("resolves relative fractions, pixel offsets, and combined edge-inset anchors", () => {
    expect(resolveAnchorToScreen({ rx: 0.5, ry: 0.25 }, bounds)).toEqual({
      x: 600,
      y: 240,
      clamped: false,
    });
    expect(resolveAnchorToScreen({ dx: 24, dy: 96 }, bounds)).toEqual({
      x: 124,
      y: 136,
      clamped: false,
    });
    expect(
      resolveAnchorToScreen({ rx: 1, dx: -36, ry: 0, dy: 28 }, bounds),
    ).toEqual({
      x: 1064,
      y: 68,
      clamped: false,
    });
  });

  test("clamps out-of-bounds anchors inside the window rectangle and reports clamped: true", () => {
    expect(resolveAnchorToScreen({ rx: 1, ry: 1 }, bounds)).toEqual({
      x: 1099,
      y: 839,
      clamped: true,
    });
    expect(resolveAnchorToScreen({ dx: -50, dy: 9999 }, bounds)).toEqual({
      x: 100,
      y: 839,
      clamped: true,
    });
  });

  test("returns null on invalid window bounds or malformed anchors", () => {
    expect(
      resolveAnchorToScreen(
        { rx: 0.5, ry: 0.5 },
        { x: 0, y: 0, width: 0, height: 100 },
      ),
    ).toBeNull();
    expect(
      resolveAnchorToScreen(
        { rx: 0.5, ry: 0.5 },
        { x: Number.NaN, y: 0, width: 100, height: 100 },
      ),
    ).toBeNull();
    expect(resolveAnchorToScreen({ rx: 1.5, ry: 0.5 }, bounds)).toBeNull();
  });
});

describe("isProfileGeometryMatch", () => {
  test("matches identical geometry and minor window chrome jitter within tolerance", () => {
    expect(
      isProfileGeometryMatch(
        SAMPLE_PROFILE,
        { x: 0, y: 40, width: 1920, height: 1040 },
        { width: 1920, height: 1080, scale: 1 },
      ),
    ).toEqual({ match: true });

    expect(
      isProfileGeometryMatch(
        SAMPLE_PROFILE,
        { x: 0, y: 32, width: 1920, height: 1048 },
        { width: 1920, height: 1080, scale: 1 },
      ),
    ).toEqual({ match: true });
  });

  test("detects display resolution changes, DPI scale changes, window resize, and non-canonical state", () => {
    const resChanged = isProfileGeometryMatch(
      SAMPLE_PROFILE,
      { x: 0, y: 40, width: 1920, height: 1040 },
      { width: 2560, height: 1440, scale: 1 },
    );
    expect(resChanged.match).toBe(false);
    expect(resChanged.reason).toContain("display size changed");

    const dpiChanged = isProfileGeometryMatch(
      SAMPLE_PROFILE,
      { x: 0, y: 40, width: 1920, height: 1040 },
      { width: 1920, height: 1080, scale: 2 },
    );
    expect(dpiChanged.match).toBe(false);
    expect(dpiChanged.reason).toContain("display scale changed");

    const winChanged = isProfileGeometryMatch(
      SAMPLE_PROFILE,
      { x: 100, y: 100, width: 1280, height: 720 },
      { width: 1920, height: 1080, scale: 1 },
    );
    expect(winChanged.match).toBe(false);
    expect(winChanged.reason).toContain("window size changed");

    const fullscreenProfile: AppMuscleMemory = {
      ...SAMPLE_PROFILE,
      canonicalState: "fullscreen",
      windowSize: undefined,
    };
    const notFullscreen = isProfileGeometryMatch(
      fullscreenProfile,
      { x: 0, y: 40, width: 1920, height: 1000 },
      { width: 1920, height: 1080, scale: 1 },
    );
    expect(notFullscreen.match).toBe(false);
    expect(notFullscreen.reason).toContain("not fullscreen");

    const maxOnlyProfile: AppMuscleMemory = {
      ...SAMPLE_PROFILE,
      canonicalState: "maximize",
      windowSize: undefined,
    };
    const notMaximized = isProfileGeometryMatch(
      maxOnlyProfile,
      { x: 50, y: 50, width: 800, height: 600 },
      { width: 1920, height: 1080, scale: 1 },
    );
    expect(notMaximized.match).toBe(false);
    expect(notMaximized.reason).toContain("does not appear maximized");
  });

  test("rejects invalid bounds or display sizes gracefully", () => {
    expect(
      isProfileGeometryMatch(SAMPLE_PROFILE, {
        x: 0,
        y: 0,
        width: -10,
        height: 500,
      }).match,
    ).toBe(false);
    expect(
      isProfileGeometryMatch(
        SAMPLE_PROFILE,
        { x: 0, y: 0, width: 1920, height: 1040 },
        { width: 0, height: 1080 },
      ).match,
    ).toBe(false);
  });

  test("keys wiki slugs and validates OS match across linux, windows, and darwin", () => {
    expect(appMemoryWikiSlug("krita", "windows")).toBe("app-ui-windows-krita");
    expect(appMemoryWikiSlug("krita", "darwin")).toBe("app-ui-darwin-krita");
    expect(appMemoryWikiSlug("krita", "linux")).toBe("app-ui-linux-krita");

    const macProfile = AppMuscleMemorySchema.parse({
      ...SAMPLE_PROFILE,
      os: "darwin",
      hotkeys: { save: ["cmd", "s"] },
    });
    const md = formatAppMuscleMemoryMarkdown(macProfile);
    expect(md).toContain("- OS: `darwin`");
    expect(parseAppMuscleMemory(md)).toEqual(macProfile);

    expect(
      isProfileGeometryMatch(
        macProfile,
        { x: 0, y: 0, width: 1920, height: 1040 },
        { width: 1920, height: 1080, scale: 1 },
        { os: "darwin" },
      ),
    ).toEqual({ match: true });

    const osMismatch = isProfileGeometryMatch(
      macProfile,
      { x: 0, y: 0, width: 1920, height: 1040 },
      { width: 1920, height: 1080, scale: 1 },
      { os: "windows" },
    );
    expect(osMismatch.match).toBe(false);
    expect(osMismatch.reason).toContain("OS changed");
  });
});
