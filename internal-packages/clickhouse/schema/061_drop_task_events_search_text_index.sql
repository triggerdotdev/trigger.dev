-- +goose Up
-- Nothing reads idx_search_text and it isn't built on insert or merge (055), so drop it.
ALTER TABLE trigger_dev.task_events_search_v2
    DROP INDEX IF EXISTS idx_search_text;

ALTER TABLE trigger_dev.task_events_search_v2
    RESET SETTING exclude_materialize_skip_indexes_on_merge;

-- +goose Down
-- Restores the definition only; existing parts are not rebuilt.
ALTER TABLE trigger_dev.task_events_search_v2
    ADD INDEX IF NOT EXISTS idx_search_text search_text
    TYPE text(tokenizer = 'ngrams', preprocessor = lowerUTF8(search_text));

ALTER TABLE trigger_dev.task_events_search_v2
    MODIFY SETTING exclude_materialize_skip_indexes_on_merge = 'idx_search_text';
