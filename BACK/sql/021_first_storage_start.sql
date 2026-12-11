BEGIN;
-- A replacement bought offline has no billing period until first activation.
ALTER TABLE wave1_meter ALTER COLUMN due_ms DROP NOT NULL;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='wave1_meter'::regclass
      AND conname='wave1_meter_pending_first_start') THEN
    ALTER TABLE wave1_meter ADD CONSTRAINT wave1_meter_pending_first_start
      CHECK(due_ms IS NOT NULL OR (kind='storage' AND running_since IS NULL AND accrued=0 AND cycle_ms IS NULL));
  END IF;
END $$;

-- Existing receipts distinguish untouched offline purchases from restarted warehouses.
UPDATE wave1_meter m SET due_ms=NULL
FROM wave1_recovery_receipts r
WHERE m.kind='storage' AND m.running_since IS NULL AND m.accrued=0 AND m.cycle_ms IS NULL
  AND m.due_ms=m.acquired_ms+3600000 AND r.corporation_id=m.corporation_id
  AND r.payload->>'action'='replace-storage' AND r.result->>'online'='false'
  AND r.result->>'node'=m.node_id::text AND r.result->>'at'=m.acquired_ms::text
  AND NOT EXISTS (SELECT 1 FROM wave1_recovery_receipts s
    WHERE s.corporation_id=m.corporation_id AND s.payload->>'action'='start' AND s.payload->>'node'=m.node_id::text);
COMMIT;
