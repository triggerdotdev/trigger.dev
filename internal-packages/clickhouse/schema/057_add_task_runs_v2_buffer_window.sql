-- +goose Up
-- A buffered task's window size and buffer key, from the run's `buffer` annotation. 0 and '' on
-- every other run. The key is only filtered on (exact match), inside the sort key's
-- environment and created_at range, so it has no skip index.
ALTER TABLE trigger_dev.task_runs_v2
ADD COLUMN IF NOT EXISTS buffer_item_count UInt32 DEFAULT 0;

ALTER TABLE trigger_dev.task_runs_v2
ADD COLUMN IF NOT EXISTS buffer_key String DEFAULT '';

-- +goose Down
ALTER TABLE trigger_dev.task_runs_v2
DROP COLUMN IF EXISTS buffer_key;

ALTER TABLE trigger_dev.task_runs_v2
DROP COLUMN IF EXISTS buffer_item_count;
