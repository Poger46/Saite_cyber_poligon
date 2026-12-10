BEGIN;
CREATE TABLE IF NOT EXISTS wave1_sale_proposals (
  id uuid PRIMARY KEY,
  request_id uuid NOT NULL,
  node_id uuid NOT NULL REFERENCES nodes(id),
  seller_corporation_id uuid NOT NULL REFERENCES corporations(id),
  buyer_corporation_id uuid NOT NULL REFERENCES corporations(id),
  invested numeric NOT NULL CHECK (invested >= 0),
  price numeric NOT NULL CHECK (price >= 0),
  stored_units integer NOT NULL CHECK (stored_units >= 0),
  status text NOT NULL CHECK (status IN ('OPEN','ACCEPTED','WITHDRAWN','EXPIRED')),
  created_ms bigint NOT NULL,
  expires_ms bigint NOT NULL CHECK (expires_ms > created_ms),
  created_by uuid NOT NULL REFERENCES players(id),
  accepted_by uuid REFERENCES players(id),
  CHECK (seller_corporation_id <> buyer_corporation_id),
  UNIQUE (seller_corporation_id, request_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS wave1_sale_one_open_per_node
  ON wave1_sale_proposals(node_id) WHERE status='OPEN';
CREATE INDEX IF NOT EXISTS wave1_sale_open_expiry
  ON wave1_sale_proposals(expires_ms) WHERE status='OPEN';
CREATE TABLE IF NOT EXISTS wave1_sale_receipts (
  buyer_corporation_id uuid NOT NULL REFERENCES corporations(id),
  request_id uuid NOT NULL,
  proposal_id uuid NOT NULL REFERENCES wave1_sale_proposals(id),
  result jsonb NOT NULL,
  created_ms bigint NOT NULL,
  PRIMARY KEY (buyer_corporation_id, request_id)
);

-- Keep the offer clock in game milliseconds, excluding completed and ongoing pauses.
CREATE TABLE IF NOT EXISTS wave1_sale_clock (
  singleton boolean PRIMARY KEY CHECK (singleton),
  paused_ms bigint,
  total_paused_ms bigint NOT NULL DEFAULT 0
);
INSERT INTO wave1_sale_clock(singleton,paused_ms)
SELECT true, CASE WHEN (SELECT status FROM game_sessions ORDER BY created_at DESC LIMIT 1)='PAUSED'
  THEN floor(extract(epoch FROM (clock_timestamp()-epoch))*1000)::bigint END FROM wave1_clock
ON CONFLICT DO NOTHING;
CREATE OR REPLACE FUNCTION wave1_update_sale_clock() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE moment bigint;
BEGIN
  IF NEW.id <> (SELECT id FROM game_sessions ORDER BY created_at DESC LIMIT 1) THEN RETURN NEW; END IF;
  SELECT floor(extract(epoch FROM (clock_timestamp()-epoch))*1000)::bigint INTO moment FROM wave1_clock;
  IF NEW.status='PAUSED' THEN
    UPDATE wave1_sale_clock SET paused_ms=moment WHERE paused_ms IS NULL;
  ELSE
    UPDATE wave1_sale_clock SET total_paused_ms=total_paused_ms+greatest(0,moment-paused_ms), paused_ms=NULL WHERE paused_ms IS NOT NULL;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS wave1_sale_session_status ON game_sessions;
CREATE TRIGGER wave1_sale_session_status AFTER INSERT OR UPDATE OF status ON game_sessions
  FOR EACH ROW EXECUTE FUNCTION wave1_update_sale_clock();
COMMIT;
