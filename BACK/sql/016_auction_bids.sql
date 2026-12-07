BEGIN;
ALTER TABLE wave1_companies ALTER COLUMN gpu_id DROP NOT NULL, ALTER COLUMN storage_id DROP NOT NULL;
ALTER TABLE wave1_meter ADD COLUMN IF NOT EXISTS bought_basis numeric NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS units integer NOT NULL DEFAULT 0 CHECK(units BETWEEN 0 AND 100),
  ADD COLUMN IF NOT EXISTS acquired_ms bigint, ADD COLUMN IF NOT EXISTS cycle_ms bigint, ADD COLUMN IF NOT EXISTS selling boolean NOT NULL DEFAULT false;
ALTER TABLE wave1_auction_lots DROP CONSTRAINT IF EXISTS wave1_auction_lots_status_check;
ALTER TABLE wave1_auction_lots ADD CONSTRAINT wave1_auction_lots_status_check CHECK(status IN ('open','unsold','sold'));
ALTER TABLE wave1_auction_lots ADD COLUMN IF NOT EXISTS leader uuid REFERENCES wave1_companies(corporation_id),
  ADD COLUMN IF NOT EXISTS price numeric NOT NULL DEFAULT 0 CHECK(price>=0 AND scale(price)=0),
  ADD COLUMN IF NOT EXISTS transferred_ms bigint, ADD COLUMN IF NOT EXISTS debt_due bigint,
  ADD COLUMN IF NOT EXISTS debt_status text CHECK(debt_status IN ('pending','paid','overdue','transferred')),
  ADD COLUMN IF NOT EXISTS kit_eligible boolean NOT NULL DEFAULT false, ADD COLUMN IF NOT EXISTS kit_used boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS wave1_auction_pending_debt ON wave1_auction_lots(leader,debt_due) WHERE debt_status='pending';
CREATE TABLE IF NOT EXISTS wave1_bids (
  company uuid NOT NULL REFERENCES wave1_companies(corporation_id), request_id uuid NOT NULL, actor uuid NOT NULL REFERENCES players(id),
  lot uuid NOT NULL REFERENCES wave1_auction_lots(id), amount numeric NOT NULL CHECK(amount>0 AND scale(amount)=0),
  game_ms bigint NOT NULL, receipt jsonb NOT NULL, PRIMARY KEY(company,request_id)
);
COMMIT;
