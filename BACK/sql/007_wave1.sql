-- Game milliseconds are measured from this single world's epoch.
CREATE TABLE IF NOT EXISTS wave1_clock (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  epoch timestamptz NOT NULL DEFAULT clock_timestamp()
);
INSERT INTO wave1_clock(singleton) VALUES(true) ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS wave1_companies (
  corporation_id uuid PRIMARY KEY REFERENCES corporations(id),
  gateway_id uuid NOT NULL UNIQUE REFERENCES nodes(id),
  gpu_id uuid NOT NULL UNIQUE REFERENCES nodes(id),
  storage_id uuid NOT NULL UNIQUE REFERENCES nodes(id),
  external_data integer NOT NULL CHECK (external_data BETWEEN 0 AND 120),
  stored_data integer NOT NULL CHECK (stored_data BETWEEN 0 AND 100),
  mode text NOT NULL DEFAULT 'accumulate' CHECK (mode IN ('accumulate','monetize')),
  online boolean NOT NULL DEFAULT true,
  debt integer NOT NULL DEFAULT 0 CHECK (debt >= 0),
  next_bill bigint NOT NULL,
  next_storage bigint NOT NULL
);
CREATE TABLE IF NOT EXISTS wave1_invitations (
  token_hash text PRIMARY KEY,
  corporation_id uuid NOT NULL REFERENCES wave1_companies(corporation_id),
  username text NOT NULL,
  role text NOT NULL CHECK (role IN ('OWNER','MEMBER')),
  expires_at timestamptz NOT NULL DEFAULT (now()+interval '24 hours'),
  used_by uuid REFERENCES players(id)
);
CREATE UNIQUE INDEX IF NOT EXISTS wave1_owner_invite ON wave1_invitations(corporation_id) WHERE role='OWNER' AND used_by IS NULL;
