BEGIN;
ALTER TABLE wave1_invitations ADD COLUMN IF NOT EXISTS netrunner boolean NOT NULL DEFAULT false;
ALTER TABLE corporation_memberships ADD COLUMN IF NOT EXISTS netrunner boolean NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS wave1_characters (
 player_id uuid PRIMARY KEY REFERENCES players(id),
 actions smallint NOT NULL DEFAULT 20 CHECK(actions BETWEEN 0 AND 22),
 action_tick bigint NOT NULL, memory boolean NOT NULL DEFAULT false,
 CHECK(actions <= 20 + 2*memory::int)
);
CREATE TABLE IF NOT EXISTS wave1_training (
 corporation_id uuid PRIMARY KEY REFERENCES wave1_companies(corporation_id),
 state jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS wave1_training_target (
 singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
 stock smallint NOT NULL CHECK(stock BETWEEN 0 AND 30),
 replenished_hour bigint NOT NULL
);
INSERT INTO wave1_training_target VALUES(true,30,0) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS wave1_training_events (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 corporation_id uuid NOT NULL REFERENCES corporations(id),
 player_id uuid NOT NULL REFERENCES players(id),
 kind text NOT NULL, game_ms bigint NOT NULL,
 amount integer NOT NULL CHECK(amount>=0),
 personal integer NOT NULL CHECK(personal BETWEEN 0 AND amount),
 remaining integer NOT NULL DEFAULT 0 CHECK(remaining BETWEEN 0 AND personal)
);
CREATE INDEX IF NOT EXISTS wave1_training_history ON wave1_training_events(corporation_id,kind,game_ms);
CREATE TABLE IF NOT EXISTS wave1_training_receipts (
 corporation_id uuid NOT NULL REFERENCES corporations(id), version integer NOT NULL,
 player_id uuid NOT NULL REFERENCES players(id), command jsonb NOT NULL,
 PRIMARY KEY(corporation_id,version)
);
COMMIT;
