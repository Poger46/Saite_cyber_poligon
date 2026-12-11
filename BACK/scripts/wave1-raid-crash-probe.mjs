import assert from 'node:assert/strict';

// This ESM loader is enabled only on the disposable worker chosen for SIGKILL.
export async function load(url,context,nextLoad) {
  const module=await nextLoad(url,context);
  if(url!==new URL('../src/wave1.mjs',import.meta.url).href) return module;
  assert.match(new URL(process.env.DATABASE_URL).pathname,/^\/qa_recovery_[0-9a-f]{12}$/);
  const source=module.source.toString(),loop='for(const entry of deliveries) {';
  assert.equal(source.split(loop).length,2,'settlement loop changed; review crash checkpoint');
  return {...module,source:`import {beforeQueueEvent} from ${JSON.stringify(import.meta.url)};\n`+
    source.replace(loop,loop+'\n    await beforeQueueEvent(c,entry);')};
}

export async function queueState(c,{alpha,gamma,operation}) {
  const {rows:[row]}=await c.query(`SELECT t.state->>'phase' AS phase,(t.state->>'reserved')::int AS reserve,
    t.state->>'transferId' AS transfer,o.sequence_id AS revoke,(t.state->>'due')::bigint AS transfer_due,
    o.due_ms,o.outcome,a.stored_data AS alpha,g.stored_data AS gamma,
    (SELECT count(*)::int FROM wave1_training_events WHERE corporation_id=a.corporation_id AND kind='TRANSFER') AS shipments
    FROM wave1_training t JOIN wave1_companies a USING(corporation_id)
    JOIN wave1_companies g ON g.corporation_id=$2 JOIN wave1_defense_ops o ON o.id=$3
    WHERE a.corporation_id=$1`,[alpha,gamma,operation]);
  return row;
}

export async function beforeQueueEvent(c,entry) {
  const target=JSON.parse(process.env.QA_RAID_CRASH);
  if(Number(entry.deadline)!==target.deadline) return;
  const second=target.deliversFirst ? entry.defense===target.operation :
    !entry.lot && !entry.defense && entry.corporation_id===target.alpha && entry.victim===target.gamma;
  if(!second) return;
  const state=await queueState(c,target);
  const {rows:[{backend}]}=await c.query('SELECT pg_backend_pid() AS backend');
  process.send({checkpoint:'before-second',backend,state});
  await new Promise(()=>{}); // The controller kills this worker with the transaction still open.
}
