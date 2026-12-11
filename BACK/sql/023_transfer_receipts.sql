ALTER TABLE wave1_training_receipts ADD COLUMN IF NOT EXISTS transfer_result jsonb;

-- An active legacy transfer still has an unambiguous command and reservation.
UPDATE wave1_training_receipts r SET transfer_result=jsonb_build_object(
  'ok',true,'version',r.version,'status','pending','requested',(r.command->>'amount')::int,
  'delivered',0,'reserved',(t.state->>'reserved')::int)
FROM wave1_training t WHERE r.corporation_id=t.corporation_id AND r.version=(t.state->>'version')::int-1
  AND t.state->>'phase'='transferring' AND r.command->>'action'='transfer' AND r.transfer_result IS NULL;

-- Roster changes and asset sales also close transfers through direct state updates.
CREATE OR REPLACE FUNCTION wave1_close_transfer_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE wave1_training_receipts SET transfer_result=transfer_result || jsonb_build_object(
    'status',coalesce(NEW.state->>'transferOutcome','cancelled'),
    'delivered',coalesce((NEW.state->>'deliveredUnits')::int,0),'reserved',0)
  WHERE corporation_id=OLD.corporation_id AND version=(OLD.state->>'version')::int-1
    AND transfer_result->>'status'='pending';
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS wave1_close_transfer ON wave1_training;
CREATE TRIGGER wave1_close_transfer AFTER UPDATE OF state ON wave1_training FOR EACH ROW
  WHEN (OLD.state->>'phase'='transferring' AND NEW.state->>'phase' IS DISTINCT FROM 'transferring')
  EXECUTE FUNCTION wave1_close_transfer_receipt();
