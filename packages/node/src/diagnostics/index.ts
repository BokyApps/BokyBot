import type { Node } from "../node.ts";
import { deviceDiagnosticsTool } from "./def.ts";

export * from "./def.ts";

export interface DiagnosticsToolOptions {
  /** Whether to advertise `device_diagnostics` in `node.hello.tools`. Default false. */
  advertise?: boolean;
}

/**
 * Registers `device_diagnostics` on a node. Desktop nodes default to `advertise: false`
 * and fail closed with `unsupported_platform`; Android nodes supply the real collector.
 */
export function registerDiagnosticsTool(
  node: Node,
  options: DiagnosticsToolOptions = {},
): void {
  node.registerTool(
    deviceDiagnosticsTool,
    () => ({
      status: "error",
      output: "",
      error: {
        code: "unsupported_platform",
        message: "device_diagnostics is only available on Android nodes",
      },
    }),
    { advertise: options.advertise ?? false },
  );
}
