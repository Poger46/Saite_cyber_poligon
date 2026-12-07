BEGIN;
SELECT singleton FROM wave1_training_target WHERE singleton FOR UPDATE;
-- Keep historical awards and convert only stock that still physically exists.
WITH balances AS (
  SELECT corporation_id, sum(remaining)::integer AS units
  FROM wave1_training_events WHERE remaining>0 GROUP BY corporation_id
)
UPDATE wave1_companies w SET stored_data=w.stored_data+b.units
FROM balances b WHERE b.corporation_id=w.corporation_id;
UPDATE wave1_training_events SET corporate_remaining=corporate_remaining+remaining,remaining=0 WHERE remaining>0;
ALTER TABLE wave1_training_events DROP CONSTRAINT IF EXISTS wave1_corporate_stock_only;
ALTER TABLE wave1_training_events ADD CONSTRAINT wave1_corporate_stock_only CHECK(remaining=0);
CREATE TABLE IF NOT EXISTS wave1_memory_requests (
  id uuid PRIMARY KEY,
  membership_id uuid NOT NULL REFERENCES corporation_memberships(id),
  status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','cancelled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  decided_by uuid REFERENCES players(id)
);
CREATE UNIQUE INDEX IF NOT EXISTS wave1_memory_pending ON wave1_memory_requests(membership_id) WHERE status='pending';
CREATE OR REPLACE FUNCTION cancel_wave1_memory_requests() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE wave1_memory_requests SET status='cancelled', decided_at=now()
    WHERE membership_id=OLD.id AND status='pending';
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS wave1_memory_membership_end ON corporation_memberships;
CREATE TRIGGER wave1_memory_membership_end AFTER UPDATE OF status ON corporation_memberships
  FOR EACH ROW WHEN (OLD.status='ACTIVE' AND NEW.status<>'ACTIVE') EXECUTE FUNCTION cancel_wave1_memory_requests();
COMMIT;
