-- Full FK indexes: partial active-incident indexes cannot serve checks after deletion.
CREATE INDEX IF NOT EXISTS incidents_attacker_fk_perf ON incidents(attacker_id);
CREATE INDEX IF NOT EXISTS incidents_defender_fk_perf ON incidents(defender_id);
CREATE INDEX IF NOT EXISTS incidents_target_fk_perf ON incidents(target_node_id);
CREATE INDEX IF NOT EXISTS incidents_source_fk_perf ON incidents(source_node_id);
CREATE INDEX IF NOT EXISTS incident_actions_player_fk_perf ON incident_actions(player_id);
CREATE INDEX IF NOT EXISTS node_discoveries_incident_fk_perf ON node_discoveries(source_incident_id);
