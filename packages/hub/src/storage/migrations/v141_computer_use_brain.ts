import type { Migration } from "./legacy-v0-v99.ts";

export const v141ComputerUseBrain: Migration = {
  version: 141,
  name: "computer_use_brain",
  sql: "\n    CREATE TABLE computer_use_brain (\n      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),\n      brain TEXT NOT NULL CHECK (json_valid(brain))\n    ) STRICT;\n  ",
};
