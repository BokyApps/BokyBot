import type { Migration } from "./legacy-v0-v99.ts";

export const v138TaskQueueLanes: Migration = {
  version: 138,
  name: "task_queue_lanes",
  sql: "ALTER TABLE tasks ADD COLUMN lane TEXT CHECK (lane IS NULL OR lane IN ('quick', 'normal', 'long'));\nALTER TABLE tasks ADD COLUMN queued_at INTEGER;\nALTER TABLE tasks ADD COLUMN queued_prompt TEXT;\nALTER TABLE tasks ADD COLUMN queued_kind TEXT CHECK (queued_kind IS NULL OR queued_kind IN ('initial', 'scheduled', 'checkin', 'restart_recovery', 'handoff', 'manual'));\nALTER TABLE tasks ADD COLUMN queued_note TEXT;\nALTER TABLE tasks ADD COLUMN queued_meta TEXT CHECK (queued_meta IS NULL OR json_valid(queued_meta));\nCREATE INDEX idx_tasks_queued_hub ON tasks (queued_at ASC, created_at ASC)\n  WHERE queued_at IS NOT NULL AND state = 'working';",
};
