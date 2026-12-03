import type { Migration } from "./legacy-v0-v99.ts";

/**
 * OB-92 (Sol's review of #556): where typing a terminal password stands. A card whose value
 * the Hub is sending to the node is `submitting` and stays `pending`, so a cancel, the
 * expiry or a restart can't settle it as "nothing was typed" while the node may be writing
 * it; the answer then makes it `entered`, `not_entered` or `unknown`. Null for every other
 * request. Additive: a nullable column, and no row changes.
 */
export const v103SecretDelivery: Migration = {
  version: 103,
  name: "secret_delivery",
  sql: `
    ALTER TABLE secret_requests ADD COLUMN delivery TEXT
      CHECK (delivery IS NULL OR delivery IN ('submitting', 'entered', 'not_entered', 'unknown'));
  `,
};
