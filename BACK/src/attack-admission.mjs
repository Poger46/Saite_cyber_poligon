// Transaction-scoped locks only for competing starts, never one global mutex.
// Hold through INSERT/COMMIT so another worker counts the committed incident.
export async function lockAttackAdmission(client, playerId, node) {
  const keys = [`attack:player:${playerId}`, `attack:node:${node.id}`];
  if (node.corporation_id) keys.push(`attack:corporation:${node.corporation_id}`);
  for (const key of keys.sort()) await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [key]);
}
