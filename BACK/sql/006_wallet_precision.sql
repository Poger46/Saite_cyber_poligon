-- Unrestricted-precision decimal columns, in whole credits. Existing nonnegative
-- balance constraints remain in force. Ledger amounts can be signed.
BEGIN;
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = 'corporations'::regclass AND attname = 'credits'
      AND atttypid = 'bigint'::regtype
  ) THEN
    ALTER TABLE corporations
      ALTER COLUMN credits TYPE numeric,
      ADD CONSTRAINT corp_credits_whole CHECK (scale(credits) = 0 AND credits < 'Infinity'::numeric);
    ALTER TABLE players
      ALTER COLUMN personal_credits TYPE numeric,
      ADD CONSTRAINT personal_credits_whole CHECK (scale(personal_credits) = 0 AND personal_credits < 'Infinity'::numeric);
    ALTER TABLE economy_transactions
      ALTER COLUMN amount TYPE numeric,
      ALTER COLUMN balance_after TYPE numeric,
      ADD CONSTRAINT ledger_amount_whole CHECK (scale(amount) = 0 AND abs(amount) < 'Infinity'::numeric),
      ADD CONSTRAINT ledger_balance_whole CHECK (scale(balance_after) = 0 AND balance_after >= 0 AND balance_after < 'Infinity'::numeric);
  END IF;
END;
$$;
COMMIT;
