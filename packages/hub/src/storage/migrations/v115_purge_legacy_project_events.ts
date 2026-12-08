import type { Migration } from "./legacy-v0-v99.ts";

/**
 * Purges legacy Project Mode / Kanban / v113 todo-project / Janitor events that
 * are no longer part of the `Event` union so client event-stream replay
 * (`client.subscribe`) never aborts on historical rows.
 */
export const v115PurgeLegacyProjectEvents: Migration = {
  version: 115,
  name: "purge_legacy_project_events",
  sql: `DELETE FROM events
  WHERE type IN (
    'project.proposed',
    'project.updated',
    'project.deleted',
    'card.updated',
    'card.deleted',
    'card.note',
    'task.comment.created',
    'task.comment.deleted',
    'janitor.alert'
  )
  OR (
    type = 'task.updated'
    AND json_extract(data, '$.task.projectId') IS NOT NULL
  )
  OR (
    type = 'task.deleted'
    AND json_extract(data, '$.projectId') IS NOT NULL
  );`,
};
