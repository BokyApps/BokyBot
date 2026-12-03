import type { Migration } from "./legacy-v0-v99.ts";

/**
 * OB-96 (Sarel 2026-11-27): model trust is gone. Any brain or model the owner adds is
 * trusted, so the owner's trusted-model list (v42/v48) and each bot's "I accept this
 * untrusted model" tick mean nothing. The list is dropped; the bots column stays (the
 * protocol keeps `Bot.untrustedModelAck` as a deprecated optional field) and is cleared.
 */
export const v104DropModelTrust: Migration = {
  version: 104,
  name: "drop_model_trust",
  sql: `
    DROP TABLE IF EXISTS model_trust;
    UPDATE bots SET untrusted_model_ack = NULL WHERE untrusted_model_ack IS NOT NULL;
  `,
};
