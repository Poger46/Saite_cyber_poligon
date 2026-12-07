BEGIN;
ALTER TABLE wave1_companies ADD COLUMN IF NOT EXISTS storage_frozen boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS wave1_personal_holdings ON wave1_training_events(player_id,corporation_id,game_ms,id) WHERE remaining>0;
CREATE TABLE IF NOT EXISTS wave1_personal_disposals (
  player_id uuid NOT NULL REFERENCES players(id),
  request_id uuid NOT NULL,
  storage_id uuid NOT NULL REFERENCES nodes(id),
  operation text NOT NULL CHECK(operation IN ('sell','give')),
  units integer NOT NULL CHECK(units>0),
  credits integer NOT NULL CHECK(credits>=0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(player_id,request_id)
);
COMMIT;
