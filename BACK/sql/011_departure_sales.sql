BEGIN;
ALTER TABLE wave1_personal_disposals DROP CONSTRAINT IF EXISTS wave1_personal_disposals_operation_check;
ALTER TABLE wave1_personal_disposals ADD CONSTRAINT wave1_personal_disposals_operation_check
  CHECK (operation IN ('sell','give','company_sale'));
CREATE TABLE IF NOT EXISTS wave1_departures (
  membership_id uuid PRIMARY KEY REFERENCES corporation_memberships(id),
  player_id uuid NOT NULL REFERENCES players(id),
  request_id uuid NOT NULL,
  choice text NOT NULL CHECK (choice IN ('sell','company_sale','keep')),
  expected_units integer NOT NULL CHECK (expected_units>=0),
  result jsonb NOT NULL,
  UNIQUE(player_id, request_id)
);
COMMIT;
