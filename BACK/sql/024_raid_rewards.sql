BEGIN;
ALTER TABLE wave1_training_events ADD COLUMN IF NOT EXISTS win_target text;
ALTER TABLE wave1_training_events ADD COLUMN IF NOT EXISTS win_level smallint CHECK(win_level BETWEEN 1 AND 5);
CREATE INDEX IF NOT EXISTS wave1_recent_target_wins
  ON wave1_training_events(corporation_id,win_target,game_ms) WHERE kind='WIN';

-- Each old win has an EXIT receipt. An invalid EXIT could also be recorded.
-- Only pair the two ordered streams when every EXIT corresponds to a win.
WITH legacy AS (
  SELECT DISTINCT corporation_id FROM wave1_training_events WHERE kind='WIN' AND win_level IS NULL
), wins AS (
  SELECT e.id,e.corporation_id,row_number() OVER w AS seq,count(*) OVER c AS total
  FROM wave1_training_events e JOIN legacy USING(corporation_id) WHERE e.kind='WIN'
  WINDOW c AS (PARTITION BY e.corporation_id), w AS (c ORDER BY e.id)
), exits AS (
  SELECT r.corporation_id,r.version,row_number() OVER w AS seq,count(*) OVER c AS total
  FROM wave1_training_receipts r JOIN legacy USING(corporation_id)
  WHERE r.command->>'action'='move' AND upper(trim(r.command->>'node'))='EXIT'
  WINDOW c AS (PARTITION BY r.corporation_id), w AS (c ORDER BY r.version)
)
UPDATE wave1_training_events e SET win_level=2,win_target=coalesce((
  SELECT lower(r.command->>'gateway') FROM wave1_training_receipts r
  WHERE r.corporation_id=x.corporation_id AND r.version<x.version AND r.command->>'action' IN ('scan','discover')
  ORDER BY r.version DESC LIMIT 1
),'training')
FROM wins w JOIN exits x USING(corporation_id,seq,total)
WHERE e.id=w.id AND e.win_level IS NULL;
COMMIT;
