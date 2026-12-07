BEGIN;
ALTER TABLE wave1_companies ADD COLUMN IF NOT EXISTS auction_case uuid,
  ADD COLUMN IF NOT EXISTS auction_state text NOT NULL DEFAULT 'none'
    CHECK (auction_state IN ('none','awaiting','recovering','open','blocked','minimum','unsold')),
  ADD COLUMN IF NOT EXISTS auction_due bigint;
CREATE TABLE IF NOT EXISTS wave1_auction_lots (
  id uuid PRIMARY KEY, corporation_id uuid NOT NULL REFERENCES wave1_companies(corporation_id),
  case_id uuid NOT NULL, opened_ms bigint NOT NULL, closes_ms bigint NOT NULL,
  opened_by uuid REFERENCES players(id), reason text NOT NULL,
  status text NOT NULL CHECK(status IN ('open','unsold')), assets jsonb NOT NULL,
  invested numeric NOT NULL, debt_at_open bigint NOT NULL, assumed_debt bigint NOT NULL,
  min_bid numeric NOT NULL CHECK(min_bid>0), max_bid numeric NOT NULL CHECK(max_bid>=min_bid)
);
CREATE UNIQUE INDEX IF NOT EXISTS wave1_open_lot ON wave1_auction_lots(corporation_id) WHERE status='open';
COMMIT;
