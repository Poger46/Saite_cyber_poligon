BEGIN;
ALTER TABLE corporation_memberships
  ADD COLUMN IF NOT EXISTS accountant boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS hack_credit_pct integer NOT NULL DEFAULT 0 CHECK(hack_credit_pct BETWEEN 0 AND 100),
  ADD COLUMN IF NOT EXISTS hack_data_pct integer NOT NULL DEFAULT 0 CHECK(hack_data_pct BETWEEN 0 AND 100),
  ADD COLUMN IF NOT EXISTS purchase_pay integer NOT NULL DEFAULT 0 CHECK(purchase_pay BETWEEN 0 AND 1000000),
  ADD COLUMN IF NOT EXISTS upgrade_pay integer NOT NULL DEFAULT 0 CHECK(upgrade_pay BETWEEN 0 AND 1000000),
  ADD COLUMN IF NOT EXISTS payroll_version integer NOT NULL DEFAULT 1;
CREATE TABLE IF NOT EXISTS payroll_resource_remainders (
 membership_id uuid NOT NULL REFERENCES corporation_memberships(id) ON DELETE CASCADE,
 resource_code varchar(40) NOT NULL,
 remainder integer NOT NULL CHECK (remainder BETWEEN 0 AND 99),
 PRIMARY KEY(membership_id,resource_code)
);
COMMIT;
