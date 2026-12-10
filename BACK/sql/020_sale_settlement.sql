BEGIN;
CREATE TABLE IF NOT EXISTS wave1_node_arrears (
  node_id uuid PRIMARY KEY REFERENCES nodes(id),
  company uuid NOT NULL REFERENCES corporations(id),
  amount bigint NOT NULL CHECK(amount>0)
);
CREATE INDEX IF NOT EXISTS wave1_node_arrears_company ON wave1_node_arrears(company);
CREATE TABLE IF NOT EXISTS wave1_sale_debts (
  proposal uuid PRIMARY KEY REFERENCES wave1_sale_proposals(id),
  node_id uuid NOT NULL REFERENCES nodes(id),
  buyer uuid NOT NULL REFERENCES corporations(id),
  amount bigint NOT NULL CHECK(amount>0),
  due_ms bigint NOT NULL,
  status text NOT NULL CHECK(status IN ('pending','paid','overdue','transferred'))
);
CREATE INDEX IF NOT EXISTS wave1_sale_debt_deadline ON wave1_sale_debts(buyer,due_ms) WHERE status='pending';
CREATE UNIQUE INDEX IF NOT EXISTS wave1_sale_one_receipt ON wave1_sale_receipts(proposal_id);
CREATE OR REPLACE VIEW wave1_due_sale_debts AS SELECT d.* FROM wave1_sale_debts d
  CROSS JOIN wave1_sale_clock c WHERE d.status='pending' AND c.paused_ms IS NULL;
CREATE OR REPLACE FUNCTION wave1_shift_sale_debts() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.paused_ms IS NOT NULL AND NEW.paused_ms IS NULL THEN
    UPDATE wave1_sale_debts SET due_ms=due_ms+(NEW.total_paused_ms-OLD.total_paused_ms)
      WHERE status='pending' AND due_ms>OLD.paused_ms;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS wave1_sale_debt_resume ON wave1_sale_clock;
CREATE TRIGGER wave1_sale_debt_resume AFTER UPDATE ON wave1_sale_clock
  FOR EACH ROW EXECUTE FUNCTION wave1_shift_sale_debts();
COMMIT;
