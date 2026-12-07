BEGIN;

CREATE TABLE IF NOT EXISTS players (
  id uuid PRIMARY KEY,
  username varchar(32),
  password_hash char(128),
  password_salt char(32),
  display_name varchar(64) NOT NULL,
  status varchar(20) NOT NULL DEFAULT 'ACTIVE',
  experience integer NOT NULL DEFAULT 0 CHECK (experience >= 0),
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE players ADD COLUMN IF NOT EXISTS username varchar(32);
ALTER TABLE players ADD COLUMN IF NOT EXISTS password_hash char(128);
ALTER TABLE players ADD COLUMN IF NOT EXISTS password_salt char(32);
ALTER TABLE players ADD COLUMN IF NOT EXISTS password_recovery_hash char(64);
ALTER TABLE players ADD COLUMN IF NOT EXISTS password_recovery_issued_at timestamptz;
ALTER TABLE players ADD COLUMN IF NOT EXISTS personal_credits bigint NOT NULL DEFAULT 1000 CHECK (personal_credits >= 0);
ALTER TABLE players ADD COLUMN IF NOT EXISTS cyber_capacity integer NOT NULL DEFAULT 10 CHECK (cyber_capacity BETWEEN 0 AND 100);
ALTER TABLE players ADD COLUMN IF NOT EXISTS specialization varchar(32) NOT NULL DEFAULT 'BALANCED';
CREATE UNIQUE INDEX IF NOT EXISTS players_username_unique ON players(lower(username)) WHERE username IS NOT NULL;

CREATE TABLE IF NOT EXISTS corporations (
  id uuid PRIMARY KEY,
  name varchar(64) NOT NULL UNIQUE,
  credits bigint NOT NULL DEFAULT 1000 CHECK (credits >= 0),
  level integer NOT NULL DEFAULT 1 CHECK (level BETWEEN 1 AND 10),
  member_limit integer NOT NULL DEFAULT 5 CHECK (member_limit BETWEEN 2 AND 50),
  server_slot_limit integer NOT NULL DEFAULT 10 CHECK (server_slot_limit BETWEEN 1 AND 20),
  status varchar(20) NOT NULL DEFAULT 'ACTIVE',
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE corporations ADD COLUMN IF NOT EXISTS corporation_type varchar(16) NOT NULL DEFAULT 'PLAYER';
ALTER TABLE corporations DROP CONSTRAINT IF EXISTS corporations_corporation_type_check;
ALTER TABLE corporations ADD CONSTRAINT corporations_corporation_type_check CHECK (corporation_type IN ('PLAYER','SYSTEM'));

CREATE TABLE IF NOT EXISTS corporation_memberships (
  id uuid PRIMARY KEY,
  corporation_id uuid NOT NULL REFERENCES corporations(id),
  player_id uuid NOT NULL REFERENCES players(id),
  role varchar(16) NOT NULL CHECK (role IN ('OWNER','OFFICER','MEMBER')),
  status varchar(16) NOT NULL DEFAULT 'ACTIVE',
  joined_at timestamptz NOT NULL DEFAULT now(),
  left_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS one_active_membership_per_player ON corporation_memberships(player_id) WHERE status='ACTIVE';
CREATE UNIQUE INDEX IF NOT EXISTS one_owner_per_corporation ON corporation_memberships(corporation_id) WHERE status='ACTIVE' AND role='OWNER';

CREATE TABLE IF NOT EXISTS corporation_invitations (
  id uuid PRIMARY KEY,
  corporation_id uuid NOT NULL REFERENCES corporations(id),
  target_player_id uuid NOT NULL REFERENCES players(id),
  invited_by_player_id uuid NOT NULL REFERENCES players(id),
  status varchar(16) NOT NULL DEFAULT 'PENDING',
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS token_bindings (
  id uuid PRIMARY KEY,
  player_id uuid NOT NULL UNIQUE REFERENCES players(id),
  serial_hash char(64) NOT NULL UNIQUE,
  serial_hint varchar(16) NOT NULL,
  status varchar(16) NOT NULL DEFAULT 'ACTIVE',
  bound_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS pairing_sessions (
  id uuid PRIMARY KEY,
  player_id uuid NOT NULL REFERENCES players(id),
  code_hash char(64) NOT NULL UNIQUE,
  status varchar(16) NOT NULL DEFAULT 'PENDING',
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS player_sessions (
  id uuid PRIMARY KEY,
  player_id uuid NOT NULL REFERENCES players(id),
  token_hash char(64) NOT NULL UNIQUE,
  client_platform varchar(32) NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE player_sessions ADD COLUMN IF NOT EXISTS client_device_id varchar(64);
ALTER TABLE player_sessions ADD COLUMN IF NOT EXISTS backgrounded_at timestamptz;

CREATE TABLE IF NOT EXISTS game_sessions (
  id uuid PRIMARY KEY,
  name varchar(96) NOT NULL,
  status varchar(20) NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','REGISTRATION','RUNNING','PAUSED','FINISHED')),
  registration_open boolean NOT NULL DEFAULT false,
  settings jsonb NOT NULL DEFAULT '{"outgoingPerPlayer":3,"incomingPerNode":3,"incomingPerCorporation":6,"interactivePerPlayer":3,"reconnectSeconds":10}'::jsonb,
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE game_sessions ADD COLUMN IF NOT EXISTS purchases_open boolean NOT NULL DEFAULT true;
INSERT INTO game_sessions(id,name,status,registration_open)
VALUES('00000000-0000-0000-0000-000000000001','Основная игровая сессия','RUNNING',true)
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS nodes (
  id uuid PRIMARY KEY,
  corporation_id uuid REFERENCES corporations(id),
  owner_type varchar(16) NOT NULL CHECK (owner_type IN ('PLAYER','SYSTEM')),
  name varchar(64) NOT NULL,
  server_type varchar(40) NOT NULL,
  difficulty integer NOT NULL CHECK (difficulty BETWEEN 1 AND 5),
  integrity integer NOT NULL DEFAULT 100 CHECK (integrity BETWEEN 0 AND 100),
  loot jsonb NOT NULL DEFAULT '{}'::jsonb,
  ai_profile jsonb NOT NULL DEFAULT '{}'::jsonb,
  parent_node_id uuid REFERENCES nodes(id) ON DELETE SET NULL,
  visibility varchar(24) NOT NULL DEFAULT 'PUBLIC' CHECK (visibility IN ('PUBLIC','BEHIND_GATEWAY')),
  is_gateway boolean NOT NULL DEFAULT false,
  status varchar(20) NOT NULL DEFAULT 'AVAILABLE',
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE nodes ADD COLUMN IF NOT EXISTS parent_node_id uuid REFERENCES nodes(id) ON DELETE SET NULL;
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS visibility varchar(24) NOT NULL DEFAULT 'PUBLIC';
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS is_gateway boolean NOT NULL DEFAULT false;
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS difficulty_rating integer CHECK (difficulty_rating BETWEEN 1 AND 100);
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS upgrades jsonb NOT NULL DEFAULT '{"firewall":0,"intrusion_detection":0,"encryption":0,"compute":0,"recovery":0}'::jsonb;
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS template_id uuid;
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS template_version integer NOT NULL DEFAULT 1;
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS rules_version varchar(24) NOT NULL DEFAULT '1.11.0';
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS spawn_mode varchar(32) NOT NULL DEFAULT 'INSTANCED_PER_PLAYER';
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS cooldown_seconds integer NOT NULL DEFAULT 0 CHECK (cooldown_seconds >= 0);
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS available_at timestamptz;
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS global_stock integer CHECK (global_stock IS NULL OR global_stock >= 0);
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS attempts_limit integer CHECK (attempts_limit IS NULL OR attempts_limit > 0);
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS schedule jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS content_status varchar(20) NOT NULL DEFAULT 'PUBLISHED';
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS vfs jsonb NOT NULL DEFAULT '{}'::jsonb;
CREATE INDEX IF NOT EXISTS nodes_parent_idx ON nodes(parent_node_id);

UPDATE nodes
SET is_gateway=true, visibility='PUBLIC'
WHERE owner_type='PLAYER' AND name LIKE '% — Gateway';

WITH gateways AS (
  SELECT DISTINCT ON (corporation_id) id,corporation_id
  FROM nodes
  WHERE owner_type='PLAYER' AND is_gateway=true AND corporation_id IS NOT NULL
  ORDER BY corporation_id,created_at
)
UPDATE nodes n
SET parent_node_id=g.id, visibility='BEHIND_GATEWAY'
FROM gateways g
WHERE n.owner_type='PLAYER' AND n.corporation_id=g.corporation_id AND n.id<>g.id
  AND n.parent_node_id IS NULL;

CREATE TABLE IF NOT EXISTS incidents (
  id uuid PRIMARY KEY,
  attacker_id uuid NOT NULL REFERENCES players(id),
  attacker_corporation_id uuid NOT NULL REFERENCES corporations(id),
  defender_id uuid REFERENCES players(id),
  defender_corporation_id uuid REFERENCES corporations(id),
  target_node_id uuid NOT NULL REFERENCES nodes(id),
  state varchar(24) NOT NULL,
  attack_progress integer NOT NULL DEFAULT 0,
  defense_progress integer NOT NULL DEFAULT 0,
  difficulty_snapshot integer NOT NULL,
  reward_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  minigame_type varchar(32),
  minigame_state jsonb NOT NULL DEFAULT '{}'::jsonb,
  expires_at timestamptz,
  winner_role varchar(24),
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE INDEX IF NOT EXISTS incidents_active_idx ON incidents(state, attacker_id, defender_corporation_id);

CREATE TABLE IF NOT EXISTS node_discoveries (
  corporation_id uuid NOT NULL REFERENCES corporations(id) ON DELETE CASCADE,
  node_id uuid NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  source_incident_id uuid REFERENCES incidents(id) ON DELETE SET NULL,
  discovered_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (corporation_id,node_id)
);
CREATE INDEX IF NOT EXISTS node_discoveries_node_idx ON node_discoveries(node_id);

ALTER TABLE incidents ADD COLUMN IF NOT EXISTS reward_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS minigame_type varchar(32);
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS minigame_state jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS expires_at timestamptz;
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS seed varchar(64);
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS rules_version varchar(24) NOT NULL DEFAULT '1.11.0';
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS balance_version varchar(24) NOT NULL DEFAULT '1.11.0';
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS membership_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE incidents ADD COLUMN IF NOT EXISTS source_node_id uuid REFERENCES nodes(id);

CREATE TABLE IF NOT EXISTS incident_idempotency (
  incident_id uuid NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  action_id varchar(80) NOT NULL,
  response jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (incident_id,action_id)
);

CREATE TABLE IF NOT EXISTS incident_actions (
  id bigserial PRIMARY KEY,
  incident_id uuid NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  player_id uuid REFERENCES players(id),
  actor_role varchar(24) NOT NULL,
  command varchar(32) NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  result jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS incident_actions_incident_idx ON incident_actions(incident_id, id);

UPDATE nodes SET loot = loot || jsonb_build_object(
  'rewardType', COALESCE(loot->>'rewardType', CASE server_type
    WHEN 'INFORMATION' THEN 'INTELLIGENCE' WHEN 'WALLET' THEN 'CREDITS' WHEN 'CLASSIFIED' THEN 'CLASSIFIED_DATA'
    WHEN 'COMPONENTS' THEN 'COMPONENTS' WHEN 'RESEARCH' THEN 'RESEARCH_DATA' WHEN 'INFRASTRUCTURE' THEN 'INFRASTRUCTURE'
    WHEN 'ARCHIVE' THEN 'ARCHIVE_DATA' WHEN 'DECOY' THEN 'SPECIAL_PRIZE' ELSE 'GAME_REWARD' END),
  'experience', COALESCE((loot->>'experience')::integer, difficulty * 40),
  'terminalRequired', COALESCE((loot->>'terminalRequired')::boolean, difficulty = 5),
  'components', COALESCE(loot->'components', '[]'::jsonb)
) WHERE owner_type='SYSTEM';

CREATE TABLE IF NOT EXISTS rewards (
  id uuid PRIMARY KEY,
  incident_id uuid NOT NULL REFERENCES incidents(id),
  player_id uuid NOT NULL REFERENCES players(id),
  corporation_id uuid REFERENCES corporations(id),
  winner_role varchar(24) NOT NULL,
  credits integer NOT NULL DEFAULT 0,
  experience integer NOT NULL DEFAULT 0,
  type varchar(32) NOT NULL,
  status varchar(24) NOT NULL,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  issued_at timestamptz NOT NULL DEFAULT now(),
  redeemed_at timestamptz,
  redeemed_by varchar(64),
  UNIQUE (incident_id, player_id)
);

ALTER TABLE rewards ADD COLUMN IF NOT EXISTS metadata jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE rewards ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1;
ALTER TABLE rewards ADD COLUMN IF NOT EXISTS terminal_id varchar(64);
ALTER TABLE rewards ADD COLUMN IF NOT EXISTS operator_id varchar(64);

CREATE TABLE IF NOT EXISTS reward_redemptions (
  id uuid PRIMARY KEY,
  reward_id uuid NOT NULL UNIQUE REFERENCES rewards(id),
  player_id uuid NOT NULL REFERENCES players(id),
  terminal_id varchar(64) NOT NULL,
  operator_id varchar(64) NOT NULL,
  identification_method varchar(20) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS economy_transactions (
  id uuid PRIMARY KEY,
  corporation_id uuid NOT NULL REFERENCES corporations(id),
  actor_player_id uuid REFERENCES players(id),
  type varchar(32) NOT NULL,
  amount bigint NOT NULL,
  balance_after bigint NOT NULL,
  entity_id uuid,
  idempotency_key varchar(128) NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE economy_transactions ADD COLUMN IF NOT EXISTS details jsonb NOT NULL DEFAULT '{}'::jsonb;

CREATE TABLE IF NOT EXISTS audit_log (
  id bigserial PRIMARY KEY,
  actor_id varchar(64),
  action varchar(64) NOT NULL,
  entity_type varchar(40) NOT NULL,
  entity_id varchar(64),
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS event_log (
  id bigserial PRIMARY KEY,
  event_id uuid NOT NULL UNIQUE,
  player_id uuid,
  event_type varchar(64) NOT NULL,
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS event_log_player_idx ON event_log(player_id,id);

CREATE TABLE IF NOT EXISTS watchlist_entries (
  id uuid PRIMARY KEY,
  corporation_id uuid NOT NULL REFERENCES corporations(id) ON DELETE CASCADE,
  signature varchar(128) NOT NULL,
  attacker_hint varchar(128),
  quality integer NOT NULL DEFAULT 1 CHECK (quality BETWEEN 1 AND 5),
  expires_at timestamptz,
  created_by_player_id uuid REFERENCES players(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(corporation_id,signature)
);

CREATE TABLE IF NOT EXISTS system_node_templates (
  id uuid PRIMARY KEY,
  code varchar(64) NOT NULL,
  version integer NOT NULL DEFAULT 1,
  name varchar(96) NOT NULL,
  server_type varchar(40) NOT NULL,
  difficulty integer NOT NULL CHECK (difficulty BETWEEN 1 AND 5),
  ai_profile jsonb NOT NULL DEFAULT '{}'::jsonb,
  minigames jsonb NOT NULL DEFAULT '[]'::jsonb,
  loot_table jsonb NOT NULL DEFAULT '{}'::jsonb,
  reward_policy jsonb NOT NULL DEFAULT '{}'::jsonb,
  spawn_mode varchar(32) NOT NULL DEFAULT 'INSTANCED_PER_PLAYER',
  cooldown_seconds integer NOT NULL DEFAULT 0,
  attempts_limit integer,
  global_stock integer,
  schedule jsonb NOT NULL DEFAULT '{}'::jsonb,
  vfs jsonb NOT NULL DEFAULT '{}'::jsonb,
  status varchar(20) NOT NULL DEFAULT 'DRAFT',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(code,version)
);

CREATE TABLE IF NOT EXISTS resource_balances (
  owner_type varchar(16) NOT NULL CHECK (owner_type IN ('PLAYER','CORPORATION')),
  owner_id uuid NOT NULL,
  resource_code varchar(40) NOT NULL,
  quantity integer NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(owner_type,owner_id,resource_code)
);

CREATE TABLE IF NOT EXISTS approval_requests (
  id uuid PRIMARY KEY,
  player_id uuid NOT NULL REFERENCES players(id),
  corporation_id uuid REFERENCES corporations(id),
  request_type varchar(24) NOT NULL CHECK (request_type IN ('IMPLANT_PURCHASE','SCRIPT_CRAFT')),
  item_code varchar(64) NOT NULL,
  cost_credits integer NOT NULL,
  cost_resources jsonb NOT NULL DEFAULT '{}'::jsonb,
  status varchar(24) NOT NULL DEFAULT 'PENDING_CORPORATE' CHECK (status IN ('PENDING_CORPORATE','PENDING_OPERATOR','APPROVED','REJECTED','REVOKED')),
  reason varchar(500),
  approved_by_player_id uuid REFERENCES players(id),
  operator_id varchar(64),
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz
);
ALTER TABLE approval_requests ADD COLUMN IF NOT EXISTS funding_type varchar(16) NOT NULL DEFAULT 'PERSONAL';
ALTER TABLE approval_requests ADD COLUMN IF NOT EXISTS reserved boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS player_items (
  id uuid PRIMARY KEY,
  player_id uuid NOT NULL REFERENCES players(id),
  item_kind varchar(16) NOT NULL CHECK (item_kind IN ('IMPLANT','SCRIPT')),
  item_code varchar(64) NOT NULL,
  status varchar(20) NOT NULL DEFAULT 'OWNED' CHECK (status IN ('OWNED','EQUIPPED','REVOKED')),
  slot varchar(24),
  charges integer,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE player_items ADD COLUMN IF NOT EXISTS heat integer NOT NULL DEFAULT 0 CHECK (heat >= 0);
ALTER TABLE player_items ADD COLUMN IF NOT EXISTS cooldown_until timestamptz;
ALTER TABLE player_items ADD COLUMN IF NOT EXISTS last_used_at timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS one_equipped_implant_per_slot ON player_items(player_id,slot) WHERE item_kind='IMPLANT' AND status='EQUIPPED';

CREATE TABLE IF NOT EXISTS corporate_operation_assignments (
  incident_id uuid NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  player_id uuid NOT NULL REFERENCES players(id),
  role varchar(24) NOT NULL,
  subgame_type varchar(32) NOT NULL,
  contribution integer NOT NULL DEFAULT 0,
  status varchar(20) NOT NULL DEFAULT 'ASSIGNED',
  PRIMARY KEY(incident_id,player_id,subgame_type)
);

CREATE TABLE IF NOT EXISTS corporation_proposals (
  id uuid PRIMARY KEY,
  corporation_id uuid NOT NULL REFERENCES corporations(id) ON DELETE CASCADE,
  proposed_by_player_id uuid NOT NULL REFERENCES players(id),
  proposal_type varchar(32) NOT NULL CHECK (proposal_type IN ('CORPORATION_UPGRADE','SERVER_UPGRADE')),
  target_node_id uuid REFERENCES nodes(id),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  status varchar(20) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED','CANCELLED')),
  decided_by_player_id uuid REFERENCES players(id),
  reason varchar(500),
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz
);

COMMIT;
