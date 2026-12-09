-- +goose Up
-- The friendly id of the run this run replays, '' on every other run. Only looked up with IN
-- inside the sort key's environment and created_at range, so it has no skip index.
ALTER TABLE trigger_dev.task_runs_v2
ADD COLUMN IF NOT EXISTS replayed_from_friendly_id String DEFAULT '';

-- +goose Down
ALTER TABLE trigger_dev.task_runs_v2
DROP COLUMN IF EXISTS replayed_from_friendly_id;
