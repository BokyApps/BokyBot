import type { Migration } from "./legacy-v0-v99.ts";

export const v115PurgeLegacyProjectEvents: Migration = {
  version: 115,
  name: "purge_legacy_project_events",
  sql: "DELETE FROM events\n  WHERE type IN (\n    'project.proposed',\n    'project.updated',\n    'project.deleted',\n    'card.updated',\n    'card.deleted',\n    'card.note',\n    'task.comment.created',\n    'task.comment.deleted',\n    'janitor.alert'\n  )\n  OR (\n    type = 'task.updated'\n    AND json_extract(data, '$.task.projectId') IS NOT NULL\n  )\n  OR (\n    type = 'task.deleted'\n    AND json_extract(data, '$.projectId') IS NOT NULL\n  );",
};
