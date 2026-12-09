/**
 * The `device_diagnostics` tool's spec, apart from its Android implementation: the Hub
 * shows it to the model and validates calls against it without loading Node/OS runtime
 * dependencies (I-01).
 */
import { defineTool } from "@bokybot/protocol";
import { z } from "zod";

export const DIAGNOSTICS_SECTIONS = [
  "battery",
  "thermal",
  "network",
  "storage",
  "memory",
  "packages",
  "usage",
  "notifications",
  "logcat",
  "dumpsys",
  "root",
] as const;
export type DiagnosticsSection = (typeof DIAGNOSTICS_SECTIONS)[number];

export const MAX_LOGCAT_LINES = 500;
export const MAX_DUMPSYS_SERVICES = 16;
export const DUMPSYS_SERVICE_RE = /^[A-Za-z0-9._-]{1,64}$/;

export const deviceDiagnosticsTool = defineTool({
  name: "device_diagnostics",
  description:
    "Inspect device health and diagnostics on an Android device (battery, thermal, network, storage, memory, packages, usage, notifications, logcat, dumpsys, and optional root diagnostics). Requesting `includeRoot: true` or the `root` section asks the user for approval.",
  targetable: true,
  risk: "read",
  egress: false,
  params: z.object({
    sections: z
      .array(z.enum(DIAGNOSTICS_SECTIONS))
      .min(1)
      .max(DIAGNOSTICS_SECTIONS.length)
      .optional()
      .describe(
        "Diagnostic sections to collect. Defaults to the non-root sections when omitted.",
      ),
    logcatLines: z
      .number()
      .int()
      .min(1)
      .max(MAX_LOGCAT_LINES)
      .optional()
      .describe(
        `Maximum number of recent logcat lines to return (1-${MAX_LOGCAT_LINES}).`,
      ),
    dumpsysServices: z
      .array(
        z.string().regex(DUMPSYS_SERVICE_RE, "invalid dumpsys service name"),
      )
      .min(1)
      .max(MAX_DUMPSYS_SERVICES)
      .optional()
      .describe(
        `Specific Android dumpsys service names to inspect (1-${MAX_DUMPSYS_SERVICES}).`,
      ),
    includeRoot: z
      .boolean()
      .optional()
      .describe(
        "Include root-only diagnostics. Asking for root requires explicit user approval.",
      ),
  }),
});
