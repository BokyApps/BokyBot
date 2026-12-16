import type { Migration } from "./legacy-v0-v99.ts";

/**
 * Preserves a device's original default name when the owner sets a custom display name, so
 * bots keep a stable device handle and the owner can reset back to the default hostname.
 */
export const v129DeviceDefaultName: Migration = {
  version: 129,
  name: "device_default_name",
  sql: "ALTER TABLE devices ADD COLUMN default_name TEXT;",
};
