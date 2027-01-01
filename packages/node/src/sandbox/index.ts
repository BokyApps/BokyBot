// Only what other modules and packages import (N-12b): the rest of the sandbox stays
// internal, so a guardrail's helper cannot become someone else's API by accident.
export { mountDenyReason } from "./mounts.ts";
export {
  type DockerSpawn,
  registerSandboxTool,
  type SandboxToolOptions,
  sandboxTool,
} from "./sandbox.ts";
export {
  createSandboxFileHandlers,
  type SandboxFileHandlers,
  type SandboxFileHandlersOptions,
} from "./scratch-files.ts";
