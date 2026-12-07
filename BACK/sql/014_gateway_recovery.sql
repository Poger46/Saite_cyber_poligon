BEGIN;
ALTER TABLE wave1_companies ADD COLUMN IF NOT EXISTS recovery_pending boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS protection_until bigint,
  ADD COLUMN IF NOT EXISTS reserved_credits numeric NOT NULL DEFAULT 0 CHECK(reserved_credits>=0 AND scale(reserved_credits)=0);
UPDATE wave1_companies SET recovery_pending=true WHERE debt>0 AND protection_until IS NULL;
CREATE TABLE IF NOT EXISTS wave1_meter (
  node_id uuid PRIMARY KEY REFERENCES nodes(id),
  corporation_id uuid NOT NULL REFERENCES wave1_companies(corporation_id),
  kind text NOT NULL CHECK(kind IN ('gpu','storage','support')),
  due_ms bigint NOT NULL, running_since bigint, accrued bigint NOT NULL DEFAULT 0 CHECK(accrued>=0)
);
CREATE INDEX IF NOT EXISTS wave1_meter_company ON wave1_meter(corporation_id);
CREATE TABLE IF NOT EXISTS wave1_recovery_receipts (
  corporation_id uuid NOT NULL REFERENCES wave1_companies(corporation_id), request_id uuid NOT NULL,
  actor uuid NOT NULL REFERENCES players(id), payload jsonb NOT NULL, result jsonb NOT NULL,
  PRIMARY KEY(corporation_id,request_id)
);
COMMIT;
