ALTER TABLE wave1_auction_lots
  ADD COLUMN IF NOT EXISTS kit_goal bigint CHECK (kit_goal >= 1800),
  ADD COLUMN IF NOT EXISTS kit_reached_ms bigint,
  ADD COLUMN IF NOT EXISTS kit_saving boolean NOT NULL DEFAULT false;
