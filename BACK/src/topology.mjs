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
  return c.query(`WITH RECURSIVE visible(id,corp,gateway) AS (
      SELECT n.id,n.corporation_id,n.id FROM nodes n ${discoveryJoin}
      WHERE ${publicGateway} AND (n.corporation_id=$1 OR d.node_id IS NOT NULL)
      UNION
      SELECT n.id,n.corporation_id,v.gateway FROM visible v JOIN nodes n ON n.parent_node_id=v.id
      WHERE NOT n.is_gateway AND n.status NOT IN ('SOLD','ARCHIVED')
        AND n.corporation_id IS NOT DISTINCT FROM v.corp
    ) SELECT n.id,n.name,n.corporation_id,n.owner_type,n.server_type,n.difficulty,
      n.difficulty_rating,n.status,n.is_gateway,c.name AS corporation_name,
      v.gateway AS map_gateway_id,NOT n.is_gateway AS map_internal,
      CASE WHEN parent.corporation_id IS NOT DISTINCT FROM n.corporation_id AND
        (n.corporation_id=$1 OR parent.id IN (SELECT id FROM visible)) THEN parent.id END AS parent_node_id,
      v.id IS NOT NULL AND n.corporation_id IS DISTINCT FROM $1 AS discovered
    FROM nodes n LEFT JOIN corporations c ON c.id=n.corporation_id
    LEFT JOIN visible v ON v.id=n.id LEFT JOIN nodes parent ON parent.id=n.parent_node_id
    WHERE (n.corporation_id=$1 AND n.status<>'SOLD') OR v.id IS NOT NULL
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

// Read the access decision and the reachable tree in the same database snapshot.
export async function readSegment(c,player,gateway,now) {
  const {rows:[segment]}=await c.query(`WITH RECURSIVE permitted AS (
    SELECT n.id,n.name,n.corporation_id,corp.name AS company,target.storage_id,
      CASE WHEN n.corporation_id=m.corporation_id THEN NULL
           ELSE (t.state->>'accessUntil')::bigint END AS expires
    FROM corporation_memberships m JOIN nodes n ON n.id=$2
    LEFT JOIN corporations corp ON corp.id=n.corporation_id
    LEFT JOIN wave1_companies attacker ON attacker.corporation_id=m.corporation_id
    LEFT JOIN wave1_training t ON t.corporation_id=m.corporation_id
    LEFT JOIN wave1_companies target ON target.gateway_id=n.id
    WHERE m.player_id=$1 AND m.status='ACTIVE' AND ${publicGateway}
      AND (n.corporation_id=m.corporation_id OR (
        m.netrunner AND attacker.online AND (t.state->>'accessUntil')::bigint>$3
        AND t.state->>'phase' IN ('access','decrypting','decoded','transferring','installing')
        AND (t.state->>'gateway'=n.id::text OR
          (t.state->>'gateway' IS NULL AND t.state->>'target'=target.corporation_id::text))
        AND EXISTS (SELECT 1 FROM node_discoveries d WHERE d.corporation_id=m.corporation_id AND d.node_id=n.id)
        AND EXISTS (SELECT 1 FROM corporation_memberships initiator WHERE initiator.id::text=t.state->>'owner'
          AND initiator.corporation_id=m.corporation_id AND initiator.status='ACTIVE' AND initiator.netrunner)
      ))
  ), tree(id,parent_node_id,name,server_type) AS (
    SELECT n.id,n.parent_node_id,n.name,n.server_type FROM nodes n JOIN permitted p ON n.parent_node_id=p.id
    WHERE NOT n.is_gateway AND n.status='AVAILABLE' AND n.corporation_id IS NOT DISTINCT FROM p.corporation_id
    UNION
    SELECT n.id,n.parent_node_id,n.name,n.server_type FROM nodes n JOIN tree parent ON n.parent_node_id=parent.id
    CROSS JOIN permitted p WHERE NOT n.is_gateway AND n.status='AVAILABLE' AND n.corporation_id IS NOT DISTINCT FROM p.corporation_id
  ) SELECT p.id,p.name,p.company,p.expires,(SELECT id FROM tree WHERE id=p.storage_id) AS storage,
    coalesce((SELECT jsonb_agg(to_jsonb(tree) ORDER BY name,id) FROM tree),'[]'::jsonb) AS nodes FROM permitted p`,
    [player,gateway,now]);
  return segment ? {gateway:segment.id,name:segment.name,company:segment.company,
    storage:segment.storage,expiresAt:segment.expires===null?null:Number(segment.expires),now,nodes:segment.nodes} : null;
}
