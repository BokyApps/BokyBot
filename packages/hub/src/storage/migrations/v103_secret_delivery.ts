import type { Migration } from "./legacy-v0-v99.ts";

export const v103SecretDelivery: Migration = {
  version: 103,
  name: "secret_delivery",
  sql: "\n    ALTER TABLE secret_requests ADD COLUMN delivery TEXT\n      CHECK (delivery IS NULL OR delivery IN ('submitting', 'entered', 'not_entered', 'unknown'));\n  ",
};
