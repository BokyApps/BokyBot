/**
 * H-72: the production {@link SandboxExec}. A workspace call is the Hub's own, with the
 * Hub's argv and no model-chosen argument, approved by the owner's `project.create` (or the
 * board action that triggered it), so it goes straight to the router: it never asks and is
 * never a run's tool call. Each call writes one audit row (INV-20) before it is sent, with
 * the project id, the operation and the owner as approver, and closes it with the outcome.
 *
 * The router still checks the device: `allowedDevices` is the project's one device and the
 * call runs as the owner, so a device the owner no longer owns or that was revoked is
 * refused there (INV-12), whatever the project row says.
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

/** The audit row kind of every workspace call. */
export const PROJECT_GIT_AUDIT_KIND = "project.git";

export interface RouterSandboxExecOptions {
  router: Pick<ToolRouter, "call">;
  audit: Pick<AuditRepo, "open" | "close">;
  project: ProjectRef;
  now?: () => number;
}

export function createRouterSandboxExec(
  options: RouterSandboxExecOptions,
): SandboxExec {
  const { router, audit, project } = options;
  const now = options.now ?? Date.now;
  return async (call: SandboxCall, meta): Promise<SandboxResult> => {
    const args: Record<string, unknown> = { ...call };
    const argsHash = await hashArgs(args);
    let auditId: number | undefined;
    try {
      const result = await router.call({
        userId: project.ownerId,
        deviceId: project.deviceId,
        allowedDevices: [project.deviceId],
        tool: "sandbox",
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
            tool: "sandbox",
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
            ? { code: e.code, message: `sandbox: ${e.message}` }
            : { code: "dispatch_failed", message: "sandbox: the call failed" },
      };
    }
  };
}
