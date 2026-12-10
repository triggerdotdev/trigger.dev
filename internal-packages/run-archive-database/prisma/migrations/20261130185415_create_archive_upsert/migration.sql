-- The archive's set upsert: one call stores a set of completed runs, one row per run id at the
-- highest change sequence sent, and answers each run with the sequence the archive holds for it
-- after the call, or with a refusal when Postgres rejects the row's own content (SQLSTATE class 22
-- or 23). Any other error fails the whole call. It makes the day partition of every "deleteAt" the
-- set needs, so the table needs no partition made ahead and has no default partition.
--
-- The caller sends one statement in its own read-committed transaction and commits it:
--   SELECT "runId", "changeSequence", "refusal" FROM "archiveUpsert"($1::jsonb, $2::bigint)
-- with the set as a JSON array of {"row": <run row by column name>, "changeSequence": "<decimal>"}
-- and the retention in milliseconds. "deleteAt" is the completion time, or the creation time when
-- there is none, plus the retention, and an update keeps the first "deleteAt".
--
-- Precondition: one call per transaction, and no earlier statement of that transaction touches
-- "TaskRunArchive". The call takes its partition lock before its first lock on the table; a second
-- call in the same transaction can deadlock with another caller.
--
-- It runs with its owner's rights (the owner of the table), so execute is revoked from PUBLIC and
-- granted only to the role that copies runs into the archive.

-- CreateFunction
CREATE OR REPLACE FUNCTION "public"."archiveUpsert"(inputs jsonb, retention_ms bigint)
RETURNS TABLE ("runId" text, "changeSequence" bigint, "refusal" text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp
AS $fn$
-- Precondition: one call per transaction, and no earlier statement of that transaction touches
-- "TaskRunArchive". The caller's statement timeout bounds every wait in here.
DECLARE
  retention interval := retention_ms * interval '1 millisecond';
  days timestamp(3)[];
  missing timestamp(3)[];
  day timestamp(3);
  day_table text;
  insert_sql text;
  update_sql text;
  input jsonb;
  incoming record;
  sent bigint;
  held bigint;
  held_delete_at timestamp(3);
BEGIN
  -- Step one: the UTC day of each "deleteAt" the set needs. A time that is not a valid timestamp
  -- counts as absent; a row with no usable time, an infinite one, or one whose day would fall
  -- outside the years 1000 to 9999 gives no day (its partition name would not be eight digits).
  -- Such a row is refused by its own insert below, so nothing here raises for any row.
  SELECT coalesce(array_agg(DISTINCT date_trunc('day', t + retention)::timestamp(3)), '{}')
    INTO days
    FROM (
      SELECT coalesce(
               CASE WHEN pg_input_is_valid(value -> 'row' ->> 'completedAt', 'timestamp(3)')
                    THEN (value -> 'row' ->> 'completedAt')::timestamp(3) END,
               CASE WHEN pg_input_is_valid(value -> 'row' ->> 'createdAt', 'timestamp(3)')
                    THEN (value -> 'row' ->> 'createdAt')::timestamp(3) END
             ) AS t
        FROM jsonb_array_elements(inputs)
    ) times
   WHERE isfinite(t)
     AND t >= timestamp '1000-01-01'
     AND extract(epoch FROM t) * 1000 + retention_ms < extract(epoch FROM timestamp '9999-12-31') * 1000;

  -- A day is missing when no relation of its name exists. A table of that name in any other state
  -- (attached, detached, or with a detach pending) is a day being dropped or already made: it is
  -- left as it is, and a run of a day being dropped is refused by its insert. This reads only the
  -- catalogue and takes no lock on the table.
  SELECT coalesce(array_agg(d ORDER BY d), '{}')
    INTO missing
    FROM unnest(days) AS d
   WHERE NOT EXISTS (
     SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = 'TaskRunArchive_' || to_char(d, 'YYYYMMDD'));

  -- The partition lock, taken before any lock on the table. Two calls that make the same day would
  -- fail, so a call that makes a partition holds it alone. A call that makes none shares it, and
  -- such calls never wait for each other.
  IF cardinality(missing) = 0 THEN
    PERFORM pg_advisory_xact_lock_shared(hashtext('TaskRunArchive'), 0);
  ELSE
    PERFORM pg_advisory_xact_lock(hashtext('TaskRunArchive'), 0);
    FOREACH day IN ARRAY missing LOOP
      day_table := 'TaskRunArchive_' || to_char(day, 'YYYYMMDD');
      -- Another call may have made it and committed while this one waited for the lock.
      CONTINUE WHEN EXISTS (
        SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relname = day_table);
      -- A standalone table, then attached: reads and inserts into other days do not wait for it.
      EXECUTE format('CREATE TABLE "public".%I (LIKE "public"."TaskRunArchive" INCLUDING ALL)',
                     day_table);
      EXECUTE format('ALTER TABLE "public".%I REPLICA IDENTITY FULL', day_table);
      EXECUTE format('ALTER TABLE "public"."TaskRunArchive" ATTACH PARTITION "public".%I '
                     'FOR VALUES FROM (%L) TO (%L)',
                     day_table, day, (day + interval '1 day')::timestamp(3));
    END LOOP;
  END IF;

  -- The insert and the update, built from the table's columns at each call, so a column added to
  -- the table needs no change here. Each takes the row as $1; the update keeps "id" and "deleteAt",
  -- and finds the held row by its id ($2) and its "deleteAt" ($3), so it visits that day alone.
  SELECT format('INSERT INTO "public"."TaskRunArchive" (%s) SELECT %s',
                string_agg(format('%I', a.attname), ', ' ORDER BY a.attnum),
                string_agg(format('($1).%I', a.attname), ', ' ORDER BY a.attnum)),
         format('UPDATE "public"."TaskRunArchive" SET %s WHERE "id" = $2 AND "deleteAt" = $3',
                string_agg(format('%I = ($1).%I', a.attname, a.attname), ', ' ORDER BY a.attnum)
                  FILTER (WHERE a.attname NOT IN ('id', 'deleteAt')))
    INTO insert_sql, update_sql
    FROM pg_attribute a
   WHERE a.attrelid = '"public"."TaskRunArchive"'::regclass AND a.attnum > 0 AND NOT a.attisdropped;

  -- Step two, per run in run id order, each in its own block: a row Postgres rejects (class 22 or
  -- 23) is refused alone, and any other error fails the whole call.
  FOR input IN
    SELECT value FROM jsonb_array_elements(inputs) ORDER BY value -> 'row' ->> 'id'
  LOOP
    "runId" := input -> 'row' ->> 'id';
    "changeSequence" := NULL;
    "refusal" := NULL;
    BEGIN
      PERFORM pg_advisory_xact_lock(hashtextextended("runId", 0));
      incoming := jsonb_populate_record(NULL::"public"."TaskRunArchive", input -> 'row');
      sent := (input ->> 'changeSequence')::bigint;
      -- This lookup visits every day: the run's "deleteAt" is known only once its row is found.
      SELECT a."changeSequence", a."deleteAt" INTO held, held_delete_at
        FROM "public"."TaskRunArchive" a WHERE a."id" = "runId";
      IF NOT FOUND THEN
        incoming."deleteAt" := coalesce(incoming."completedAt", incoming."createdAt") + retention;
        incoming."changeSequence" := sent;
        EXECUTE insert_sql USING incoming;
      ELSIF held < sent THEN
        incoming."changeSequence" := sent;
        EXECUTE update_sql USING incoming, "runId", held_delete_at;
      END IF;
      -- The read back visits the row's own day: the held one, or the one just inserted.
      SELECT a."changeSequence" INTO "changeSequence"
        FROM "public"."TaskRunArchive" a
       WHERE a."id" = "runId" AND a."deleteAt" = coalesce(held_delete_at, incoming."deleteAt");
    EXCEPTION WHEN data_exception OR integrity_constraint_violation THEN
      "changeSequence" := NULL;
      "refusal" := SQLSTATE || ': ' || SQLERRM;
    END;
    RETURN NEXT;
  END LOOP;
END
$fn$;

-- Revoke
REVOKE EXECUTE ON FUNCTION "public"."archiveUpsert"(jsonb, bigint) FROM PUBLIC;
