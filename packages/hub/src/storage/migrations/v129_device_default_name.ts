import type { Migration } from "./legacy-v0-v99.ts";

export const v129DeviceDefaultName: Migration = {
  version: 129,
  name: "device_default_name",
  sql: "ALTER TABLE devices ADD COLUMN default_name TEXT;",
};
