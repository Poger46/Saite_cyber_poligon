-- Additive, rerunnable indexes. Apply during a maintenance window.
CREATE INDEX IF NOT EXISTS memberships_corp_active_perf ON corporation_memberships(corporation_id,player_id) WHERE status='ACTIVE';
CREATE INDEX IF NOT EXISTS sessions_player_live_perf ON player_sessions(player_id,last_seen_at DESC) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS incidents_attacker_corp_history_perf ON incidents(attacker_corporation_id,created_at DESC);
CREATE INDEX IF NOT EXISTS incidents_defender_corp_history_perf ON incidents(defender_corporation_id,created_at DESC);
CREATE INDEX IF NOT EXISTS incidents_unfinished_player_perf ON incidents(attacker_id) WHERE finished_at IS NULL;
CREATE INDEX IF NOT EXISTS incidents_unfinished_target_perf ON incidents(target_node_id) WHERE finished_at IS NULL;
CREATE INDEX IF NOT EXISTS incidents_unfinished_corp_perf ON incidents(defender_corporation_id) WHERE finished_at IS NULL;
CREATE INDEX IF NOT EXISTS nodes_corp_perf ON nodes(corporation_id);
CREATE INDEX IF NOT EXISTS rewards_player_history_perf ON rewards(player_id,issued_at DESC);
CREATE INDEX IF NOT EXISTS invitations_player_pending_perf ON corporation_invitations(target_player_id) WHERE status='PENDING';
CREATE INDEX IF NOT EXISTS economy_corp_history_perf ON economy_transactions(corporation_id,created_at DESC);
CREATE INDEX IF NOT EXISTS items_player_perf ON player_items(player_id);
CREATE INDEX IF NOT EXISTS requests_player_history_perf ON approval_requests(player_id,created_at DESC);
CREATE INDEX IF NOT EXISTS requests_corp_pending_perf ON approval_requests(corporation_id) WHERE status='PENDING_CORPORATE';
CREATE INDEX IF NOT EXISTS assignments_player_perf ON corporate_operation_assignments(player_id,incident_id);
CREATE INDEX IF NOT EXISTS proposals_corp_history_perf ON corporation_proposals(corporation_id,created_at DESC);
-- Winner-only indexes stay small when load creates many aborted incidents.
CREATE INDEX IF NOT EXISTS incidents_attack_wins_perf ON incidents(attacker_corporation_id) WHERE winner_role='ATTACKER';
CREATE INDEX IF NOT EXISTS incidents_defense_wins_perf ON incidents(defender_corporation_id) WHERE winner_role='DEFENDER' AND defender_corporation_id IS NOT NULL;
