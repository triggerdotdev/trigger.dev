-- +goose Up
-- Logs search shows at most 30 days, so keep 30 + 7 like task events.
-- materialize_ttl_after_modify = 0 changes metadata only: existing parts keep their old expiry.
ALTER TABLE trigger_dev.task_events_search_v2
    MODIFY TTL toDateTime(triggered_timestamp) + INTERVAL 37 DAY
    SETTINGS materialize_ttl_after_modify = 0;

-- +goose Down
ALTER TABLE trigger_dev.task_events_search_v2
    MODIFY TTL toDateTime(triggered_timestamp) + INTERVAL 90 DAY
    SETTINGS materialize_ttl_after_modify = 0;
