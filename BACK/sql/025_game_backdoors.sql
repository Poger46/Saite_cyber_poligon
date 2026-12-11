BEGIN;
CREATE TABLE IF NOT EXISTS wave1_backdoors (
  id uuid PRIMARY KEY,
  company uuid NOT NULL REFERENCES wave1_companies(corporation_id),
  gateway uuid NOT NULL REFERENCES nodes(id),
  support uuid NOT NULL REFERENCES nodes(id),
  installed_ms bigint NOT NULL,
  detected boolean NOT NULL DEFAULT false,
  deleted boolean NOT NULL DEFAULT false
);
CREATE UNIQUE INDEX IF NOT EXISTS wave1_backdoor_gateway ON wave1_backdoors(company,gateway) WHERE NOT deleted;
ALTER TABLE wave1_defense_ops ADD COLUMN IF NOT EXISTS backdoor uuid REFERENCES wave1_backdoors(id);
ALTER TABLE wave1_defense_ops DROP CONSTRAINT IF EXISTS wave1_defense_ops_action_check;
ALTER TABLE wave1_defense_ops ADD CONSTRAINT wave1_defense_ops_action_check
  CHECK(action IN ('scan-network','revoke-session','remove-backdoor') AND (action='remove-backdoor')=(backdoor IS NOT NULL));
COMMIT;
