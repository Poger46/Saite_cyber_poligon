export function nodeVisibleToCorporation(node, corporationId, discovered = false) {
  if (!node || node.status !== "AVAILABLE") return false;
  return node.visibility === "PUBLIC" || node.is_gateway === true || node.corporation_id === corporationId || discovered === true;
}

export function segmentShouldReveal(node, winnerRole) {
  return node?.is_gateway === true && winnerRole === "ATTACKER";
}

const publicGateway = "n.is_gateway AND n.status='AVAILABLE' AND n.visibility='PUBLIC'";
const discoveryJoin = "LEFT JOIN node_discoveries d ON d.node_id=n.id AND d.corporation_id=$1";

export async function gatewayMap(c, corporation) {
  if (!corporation) return {rows:[]};
  return c.query(`SELECT n.id,n.name,n.corporation_id,n.owner_type,n.server_type,n.difficulty,
      n.difficulty_rating,n.status,n.is_gateway,c.name AS corporation_name,d.node_id IS NOT NULL AS discovered
    FROM nodes n LEFT JOIN corporations c ON c.id=n.corporation_id ${discoveryJoin}
    WHERE ${publicGateway} AND (n.corporation_id=$1 OR d.node_id IS NOT NULL)
    ORDER BY n.created_at,n.id`,[corporation]);
}

export async function nextUnknownGateway(c, corporation) {
  const {rows}=await c.query(`SELECT n.id FROM nodes n ${discoveryJoin}
    WHERE ${publicGateway} AND n.corporation_id IS DISTINCT FROM $1 AND d.node_id IS NULL
    ORDER BY n.created_at,n.id LIMIT 1`,[corporation]);
  return rows[0]?.id;
}

export async function recordGatewayDiscovery(c, corporation, gateway) {
  const {rows}=await c.query(`INSERT INTO node_discoveries(corporation_id,node_id)
    SELECT $1,n.id FROM nodes n WHERE n.id=$2 AND ${publicGateway} AND n.corporation_id IS DISTINCT FROM $1::uuid
    ON CONFLICT DO NOTHING RETURNING node_id`,[corporation,gateway]);
  return rows.length===1;
}
