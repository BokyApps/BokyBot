import type { Migration } from "./legacy-v0-v99.ts";

export const v104DropModelTrust: Migration = {
  version: 104,
  name: "drop_model_trust",
  sql: "\n    DROP TABLE IF EXISTS model_trust;\n    UPDATE bots SET untrusted_model_ack = NULL WHERE untrusted_model_ack IS NOT NULL;\n  ",
};
