BEGIN;
ALTER TABLE wave1_training_events ALTER COLUMN player_id DROP NOT NULL;
ALTER TABLE wave1_training_events ADD COLUMN IF NOT EXISTS corporate_remaining integer NOT NULL DEFAULT 0 CHECK(corporate_remaining>=0);
ALTER TABLE wave1_training_events ADD COLUMN IF NOT EXISTS source_id uuid REFERENCES wave1_companies(corporation_id);
ALTER TABLE wave1_training_events ADD COLUMN IF NOT EXISTS debits jsonb;
CREATE INDEX IF NOT EXISTS wave1_available_lots ON wave1_training_events(corporation_id,game_ms,id) WHERE remaining>0 OR corporate_remaining>0;
CREATE INDEX IF NOT EXISTS wave1_victim_quota ON wave1_training_events(source_id,game_ms) WHERE source_id IS NOT NULL;
ALTER TABLE wave1_companies ADD COLUMN IF NOT EXISTS born_ms bigint;
ALTER TABLE wave1_companies ADD COLUMN IF NOT EXISTS auto_sell boolean NOT NULL DEFAULT false;
ALTER TABLE wave1_companies DROP CONSTRAINT IF EXISTS wave1_companies_mode_check;
ALTER TABLE wave1_companies ADD CONSTRAINT wave1_companies_mode_check CHECK(mode IN ('accumulate','monetize','auto'));
WITH migrated AS (
  UPDATE wave1_companies w SET born_ms=greatest(0,floor(extract(epoch FROM (c.created_at-clock.epoch))*1000)::bigint)
  FROM corporations c,wave1_clock clock WHERE c.id=w.corporation_id AND w.born_ms IS NULL RETURNING w.*
)
INSERT INTO wave1_training_events(corporation_id,kind,game_ms,amount,personal,corporate_remaining)
SELECT corporation_id,'OPENING',born_ms,stored_data,0,stored_data FROM migrated WHERE stored_data>0;
CREATE TABLE IF NOT EXISTS wave1_support (
  node_id uuid PRIMARY KEY REFERENCES nodes(id), corporation_id uuid NOT NULL REFERENCES wave1_companies(corporation_id),
  request_id uuid NOT NULL, next_bill bigint NOT NULL, UNIQUE(corporation_id,request_id)
);
COMMIT;
