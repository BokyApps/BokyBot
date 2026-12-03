import { describe, expect, test } from "bun:test";
import { newId } from "@bokybot/protocol";
import type { ToolCallRequest, ToolResult } from "../nodes/router.ts";
import { createDeviceFolderExec } from "./device-folder-exec.ts";

describe("H-73: the Hub's git calls in a device folder", () => {
  test("are plain shell calls in the project's folder, with one audit row each", async () => {
    const calls: ToolCallRequest[] = [];
    const rows: string[] = [];
    const exec = createDeviceFolderExec({
      router: {
        call: async (req): Promise<ToolResult> => {
          calls.push(req);
          req.beforeDispatch?.({
            callId: newId("toolCall"),
            deviceId: req.deviceId as ToolResult["deviceId"],
            ownerId: req.userId,
            tool: req.tool,
            risk: req.risk,
            issuedAt: 0,
            expiresAt: 30_000,
            timeoutMs: 30_000,
          });
          return {
            callId: newId("toolCall"),
            deviceId: req.deviceId as ToolResult["deviceId"],
            status: "ok",
            output: "",
            truncated: false,
            exitCode: 0,
            durationMs: 1,
          };
        },
      },
      audit: {
        open: () => {
          rows.push("open");
          return 1;
        },
        close: () => {
          rows.push("close");
          return true;
        },
      },
      project: {
        id: "prj_h73",
        ownerId: newId("user"),
        deviceId: newId("device"),
        kind: "device-folder",
      },
      now: () => 0,
    });

    const result = await exec(
      {
        command: "git --version",
        cwd: "~/bokybot-projects/prj_h73",
        image: "unused",
        network: false,
        pull: "never",
        strictCwd: true,
        timeoutMs: 1_000,
      },
      { op: "create" },
    );

    expect(result.ok).toBe(true);
    expect(calls[0]?.tool).toBe("shell");
    // No container: the image and the pull policy are not sent to the device.
    expect(calls[0]?.args).toEqual({
      command: "git --version",
      cwd: "~/bokybot-projects/prj_h73",
    });
    expect(rows).toEqual(["open", "close"]);
  });
});
