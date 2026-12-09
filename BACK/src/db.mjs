import pg from "pg";
import { config } from "./config.mjs";

const { Pool } = pg;
const poolSize = Number(process.env.DB_POOL_MAX || 20);
if (!Number.isInteger(poolSize) || poolSize < 1 || poolSize > 50) throw Error('DB_POOL_MAX must be 1..50');
export const pool = new Pool({ connectionString: config.databaseUrl, max: poolSize, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 5000 });
pool.on('error', error => console.error('Pool connection error', error.code || 'DB_ERROR'));
// Kept outside the game pool so its queue cannot suppress the only backend.
export const readinessPool = new Pool({ connectionString: config.databaseUrl, max: 1, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 1000, statement_timeout: 1000, query_timeout: 1500 });
readinessPool.on('error', error => console.error('Readiness connection error', error.code || 'DB_ERROR'));

export async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally { client.release(); }
}

export async function audit(client, actorId, action, entityType, entityId, details = {}) {
  await client.query("INSERT INTO audit_log(actor_id,action,entity_type,entity_id,details) VALUES($1,$2,$3,$4,$5)", [actorId, action, entityType, entityId, details]);
}
