BEGIN;
ALTER TABLE wave1_meter
  ADD COLUMN IF NOT EXISTS equipment_level integer NOT NULL DEFAULT 1 CHECK(equipment_level>=1),
  ADD COLUMN IF NOT EXISTS upgrade_project jsonb,
  ADD COLUMN IF NOT EXISTS upgrade_basis numeric NOT NULL DEFAULT 0 CHECK(upgrade_basis>=0);
ALTER TABLE wave1_meter DROP CONSTRAINT IF EXISTS wave1_meter_units_check;
ALTER TABLE wave1_meter ADD CONSTRAINT wave1_meter_units_check CHECK(units BETWEEN 0 AND 100::bigint*equipment_level);
ALTER TABLE wave1_companies DROP CONSTRAINT IF EXISTS wave1_companies_stored_data_check;
-- The main store's meter determines capacity, including when a purchased node becomes primary.
ALTER TABLE wave1_companies ADD CONSTRAINT wave1_companies_stored_data_check CHECK(stored_data>=0);
COMMIT;
