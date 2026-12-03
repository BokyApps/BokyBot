/**
 * H-73: the Hub's own git calls for a project whose workspace is a folder on one of the
 * owner's devices.
 *
 * The sandbox adapter (`workspace-exec.ts`) sends every workspace call as a pinned
 * `sandbox` call: the project's folder mounted in a container, no network, the Hub's
 * pinned image. A device folder has no container: the same git commands run on the device
 * itself, in the same home-relative path (`~/bokybot-projects/...`), so the image and the
 * pull policy are nothing and the network is the device's own. The device's own policy is
 * what governs the card runs there (H-73); these calls are the Hub's own, with the Hub's
 * argv and no model-chosen argument.
 *
 * The commands are H-72's own: the same hardened git, the same layout, one audit row per
 * call (INV-20). Only the container is missing.
 */
import { hashArgs } from "@bokybot/protocol";
import { ToolRouteError, type ToolRouter } from "../nodes/router.ts";
import type { AuditRepo } from "../storage/audit.ts";
import type {
  ProjectRef,
  SandboxCall,
  SandboxExec,
  SandboxResult,
} from "./workspace.ts";
import { PROJECT_GIT_AUDIT_KIND } from "./workspace-exec.ts";

export interface DeviceFolderExecOptions {
  router: Pick<ToolRouter, "call">;
  audit: Pick<AuditRepo, "open" | "close">;
  project: ProjectRef;
  now?: () => number;
}

/**
 * The device-folder twin of {@link createRouterSandboxExec}: one workspace call, sent to
 * the device as a plain command in the project's own folder.
 */
export function createDeviceFolderExec(
  options: DeviceFolderExecOptions,
): SandboxExec {
  const { router, audit, project } = options;
  const now = options.now ?? Date.now;
  return async (call: SandboxCall, meta): Promise<SandboxResult> => {
    // The command and the folder are the Hub's own; a device folder has no image and no
    // pull, so those fields are simply not sent.
    const args: Record<string, unknown> = {
      command: call.command,
      cwd: call.cwd,
    };
    const argsHash = await hashArgs(args);
    let auditId: number | undefined;
    try {
      const result = await router.call({
        userId: project.ownerId,
        deviceId: project.deviceId,
        allowedDevices: [project.deviceId],
        tool: "shell",
        args,
        risk: "exec",
        ...(call.timeoutMs === undefined ? {} : { timeoutMs: call.timeoutMs }),
        beforeDispatch: (info) => {
          auditId = audit.open({
            userId: project.ownerId,
            ts: now(),
            kind: PROJECT_GIT_AUDIT_KIND,
            callId: info.callId,
            deviceId: info.deviceId,
            tool: "shell",
            argsHash,
            decision: "approved",
            approverUserId: project.ownerId,
            detail: { projectId: project.id, op: meta.op },
          });
        },
      });
      if (auditId !== undefined) {
        audit.close(project.ownerId, auditId, {
          status: result.status,
          closedAt: now(),
        });
      }
      return {
        ok: result.status === "ok",
        output: result.output,
        ...(result.exitCode === undefined ? {} : { exitCode: result.exitCode }),
        ...(result.error ? { error: result.error } : {}),
      };
    } catch (e) {
      if (auditId !== undefined) {
        audit.close(project.ownerId, auditId, {
          status: e instanceof ToolRouteError ? e.code : "error",
          closedAt: now(),
        });
      }
      // Nothing ran (refused by the router or the node): a fixed reason, no node text.
      return {
        ok: false,
        output: "",
        error:
          e instanceof ToolRouteError
            ? { code: e.code, message: `workspace: ${e.message}` }
            : {
                code: "dispatch_failed",
                message: "workspace: the call failed",
              },
      };
    }
  };
}
