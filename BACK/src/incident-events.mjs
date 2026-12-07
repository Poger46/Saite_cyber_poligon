// Resolve current membership on every event: never cache authorization/audiences.
export async function incidentAudience(client, incident) {
  const ids = new Set([incident.attacker_id, incident.defender_id].filter(Boolean));
  const corporations = [...new Set([incident.attacker_corporation_id, incident.defender_corporation_id].filter(Boolean))];
  if (corporations.length) {
    const { rows } = await client.query("SELECT DISTINCT player_id FROM corporation_memberships WHERE corporation_id=ANY($1::uuid[]) AND status='ACTIVE'", [corporations]);
    for (const row of rows) ids.add(row.player_id);
  }
  return [...ids];
}

export async function persistEvents(client, records) {
  if (!records.length) return;
  await client.query(`INSERT INTO event_log(event_id,player_id,event_type,payload)
    SELECT event_id,player_id,event_type,payload
    FROM jsonb_to_recordset($1::jsonb) AS e(event_id uuid,player_id uuid,event_type text,payload jsonb)`, [JSON.stringify(records)]);
}
