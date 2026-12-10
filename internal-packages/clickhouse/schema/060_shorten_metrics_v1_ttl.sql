-- +goose Up
-- 30 days (the longest plan query period) plus a 7-day grace period. Without
-- materialize_ttl_after_modify = 0 the ALTER rewrites every existing part. Parts
-- already stored keep their 60-day expiry and age out on their own.
ALTER TABLE trigger_dev.metrics_v1
    MODIFY TTL bucket_start + INTERVAL 37 DAY
    SETTINGS materialize_ttl_after_modify = 0;

-- +goose Down
ALTER TABLE trigger_dev.metrics_v1
    MODIFY TTL bucket_start + INTERVAL 60 DAY
    SETTINGS materialize_ttl_after_modify = 0;
