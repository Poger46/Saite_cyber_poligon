BEGIN;
CREATE TABLE IF NOT EXISTS wave1_detected_sessions (
  id uuid PRIMARY KEY,
  company uuid NOT NULL REFERENCES corporations(id),
  attacker uuid NOT NULL REFERENCES corporations(id),
  session_key text NOT NULL,
  expires_ms bigint NOT NULL,
  UNIQUE(company,attacker,session_key)
);
CREATE TABLE IF NOT EXISTS wave1_defense_ops (
  id uuid PRIMARY KEY,
  sequence_id uuid NOT NULL,
  company uuid NOT NULL REFERENCES corporations(id),
  member uuid NOT NULL REFERENCES corporation_memberships(id),
  action text NOT NULL CHECK(action IN ('scan-network','revoke-session')),
  detection uuid REFERENCES wave1_detected_sessions(id),
  due_ms bigint NOT NULL,
  outcome text NOT NULL DEFAULT 'pending',
  CHECK((action='revoke-session')=(detection IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS wave1_defense_due ON wave1_defense_ops(due_ms) WHERE outcome='pending';
CREATE INDEX IF NOT EXISTS wave1_defense_company ON wave1_defense_ops(company,due_ms DESC);
COMMIT;
