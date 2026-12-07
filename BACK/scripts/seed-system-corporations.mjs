import { randomUUID } from "node:crypto";
import pg from "pg";
import { createMission } from "../src/minigames.mjs";
import { infrastructureTemplate, rewardForSystemNode, systemCorporations, validateSystemInfrastructure } from "../src/system-corporations.mjs";

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required");
validateSystemInfrastructure();

const { Pool } = pg;
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
const client = await pool.connect();
try {
  await client.query("BEGIN");
  for (const corporation of systemCorporations) {
    const corporationId = randomUUID();
    const created = (await client.query(`
      INSERT INTO corporations(id,name,credits,level,member_limit,server_slot_limit,corporation_type)
      VALUES($1,$2,0,10,50,20,'SYSTEM')
      ON CONFLICT(name) DO UPDATE SET corporation_type='SYSTEM',status='ACTIVE'
      RETURNING id`, [corporationId, corporation.name])).rows[0];
    const existing = await client.query("SELECT id,name,ai_profile FROM nodes WHERE corporation_id=$1 AND owner_type='SYSTEM'", [created.id]);
    if (existing.rows.length && existing.rows.length !== infrastructureTemplate.length) {
      throw new Error(`${corporation.name}: expected 0 or 30 system nodes, found ${existing.rows.length}`);
    }
    const existingByKey = new Map(existing.rows.map((node) => [node.ai_profile?.infrastructureKey, node]));
    const ids = new Map();
    for (const node of infrastructureTemplate) {
      const current = existingByKey.get(node.key); const id = current?.id || randomUUID();
      const parentNodeId = node.parent ? ids.get(node.parent) : null;
      const mission = createMission(node.type, node.difficulty);
      const loot = rewardForSystemNode(corporation, node);
      const aiProfile = { strategy: mission.type, stages: mission.state.mission.stages.length, level: node.difficulty, zone: node.zone || "EDGE", infrastructureKey: node.key };
      if (current) {
        await client.query("UPDATE nodes SET name=$2,server_type=$3,difficulty=$4,loot=$5,ai_profile=$6,parent_node_id=$7,visibility=$8,is_gateway=$9,status='AVAILABLE' WHERE id=$1", [id, `${corporation.code} — ${node.name}`, node.type, node.difficulty, loot, aiProfile, parentNodeId, node.gateway ? "PUBLIC" : "BEHIND_GATEWAY", node.gateway === true]);
      } else {
        await client.query(`INSERT INTO nodes(id,corporation_id,owner_type,name,server_type,difficulty,loot,ai_profile,parent_node_id,visibility,is_gateway)
          VALUES($1,$2,'SYSTEM',$3,$4,$5,$6,$7,$8,$9,$10)`, [id, created.id, `${corporation.code} — ${node.name}`, node.type, node.difficulty, loot, aiProfile, parentNodeId, node.gateway ? "PUBLIC" : "BEHIND_GATEWAY", node.gateway === true]);
      }
      ids.set(node.key, id);
    }
    await client.query("INSERT INTO audit_log(actor_id,action,entity_type,entity_id,details) VALUES('seed','SYSTEM_CORPORATION_REWARDS_SYNCED','corporation',$1,$2)", [created.id, { name: corporation.name, nodes: infrastructureTemplate.length, code: corporation.code }]);
    console.log(`${existing.rows.length ? "updated" : "created"} ${corporation.name}: 30 nodes with rewards`);
  }
  await client.query("COMMIT");
} catch (error) {
  await client.query("ROLLBACK");
  throw error;
} finally {
  client.release();
  await pool.end();
}
