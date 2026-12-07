// Read at most 100 rows from each corporation index before joining payload data.
// UNION removes duplicates when the same corporation occurs on both sides.
export function incidentHistorySql(compact = false) {
  return `WITH recent AS MATERIALIZED (
    SELECT id,created_at FROM (
      (SELECT id,created_at FROM incidents WHERE attacker_corporation_id=$1 ORDER BY created_at DESC LIMIT 100)
      UNION
      (SELECT id,created_at FROM incidents WHERE defender_corporation_id=$1 ORDER BY created_at DESC LIMIT 100)
    ) candidates ORDER BY created_at DESC LIMIT 100
  ) SELECT ${compact ? `i.id,i.attacker_id,i.attacker_corporation_id,i.defender_id,i.defender_corporation_id,
      i.target_node_id,i.state,i.attack_progress,i.defense_progress,i.difficulty_snapshot,i.reward_snapshot,
      i.minigame_type,CASE WHEN i.finished_at IS NULL THEN i.minigame_state ELSE '{}'::jsonb END AS minigame_state,
      i.expires_at,i.winner_role,i.created_at,i.finished_at,i.source_node_id,i.rules_version,i.balance_version` : 'i.*'},
      n.name target_name,n.owner_type target_owner_type,a.display_name attacker_name,d.display_name defender_name
    FROM recent r JOIN incidents i ON i.id=r.id
    JOIN nodes n ON n.id=i.target_node_id JOIN players a ON a.id=i.attacker_id
    LEFT JOIN players d ON d.id=i.defender_id ORDER BY i.created_at DESC`;
}

// Exclude aborted/unfinished operations before aggregation, using winner indexes.
// Corporations without wins still receive zero through the leaderboard LEFT JOIN.
export const incidentWinStatsSql = `SELECT attacker_corporation_id corporation_id,count(*) attack_wins,0::bigint defense_wins
  FROM incidents WHERE winner_role='ATTACKER' GROUP BY attacker_corporation_id
  UNION ALL
  SELECT defender_corporation_id corporation_id,0::bigint attack_wins,count(*) defense_wins
  FROM incidents WHERE winner_role='DEFENDER' AND defender_corporation_id IS NOT NULL GROUP BY defender_corporation_id`;
