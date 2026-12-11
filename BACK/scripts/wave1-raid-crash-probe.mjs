import assert from 'node:assert/strict';

// This ESM loader is enabled only on the disposable worker chosen for SIGKILL.
export async function load(url,context,nextLoad) {
  const module=await nextLoad(url,context);
  const postCommit=JSON.parse(process.env.QA_RAID_CRASH).checkpoint==='after-commit';
  const wave=url===new URL('../src/wave1.mjs',import.meta.url).href;
  const database=url===new URL('../src/db.mjs',import.meta.url).href;
  if(!wave && !(database && postCommit)) return module;
  assert.match(new URL(process.env.DATABASE_URL).pathname,/^\/qa_recovery_[0-9a-f]{12}$/);
  let source=module.source.toString();
  function insert(anchor,replacement) {
    assert.equal(source.split(anchor).length,2,'source changed; review crash checkpoint');
    source=source.replace(anchor,replacement);
  }
  if(database) {
    const commit='await client.query("COMMIT");';
    insert(commit,commit+'\n    await afterCommit(client,result);');
  } else {
    const loop='for(const entry of deliveries) {';
    insert(loop,loop+'\n    await beforeQueueEvent(c,entry);');
    if(postCommit) {
      const clock='const now=await gameTime(c);';
      insert(clock,'await armCommitProbe(c,id,options.command);\n  '+clock);
    }
  }
  return {...module,source:`import {beforeQueueEvent,armCommitProbe,afterCommit} from ${JSON.stringify(import.meta.url)};\n`+source};
}

const transactions=new WeakMap();
export async function armCommitProbe(c,company,cmd) {
  const t=JSON.parse(process.env.QA_RAID_CRASH);
  if(company!==t.commandCompany || cmd?.action!==t.command.action) return;
  assert.deepEqual(cmd,t.command);
  const state=await queueState(c,t);
  assert.deepEqual([state.phase,state.outcome,state.reserve,state.shipments],['transferring','pending',10,0]);
  // The actual player request holds the world lock. Cross the shared deadline on
  // the restored database now so the background timer cannot settle it first.
  await c.query("UPDATE wave1_clock SET epoch=clock_timestamp()-($1::bigint*interval '1 millisecond')",[t.deadline+1]);
  transactions.set(c,[]);
}

export async function afterCommit(c,result) {
  const order=transactions.get(c);
  if(!order) return;
  transactions.delete(c);
  process.send({checkpoint:'after-commit',state:{order,result}});
  await new Promise(()=>{}); // COMMIT returned, but the HTTP handler has not received the result.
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
  if(target.checkpoint==='after-commit') {
    const order=transactions.get(c);
    if(order && entry.defense===target.operation) order.push('revoke');
    if(order && !entry.defense && entry.corporation_id===target.alpha && entry.victim===target.gamma) order.push('delivery');
    return;
  }
  const second=target.deliversFirst ? entry.defense===target.operation :
    !entry.lot && !entry.defense && entry.corporation_id===target.alpha && entry.victim===target.gamma;
  if(!second) return;
  const state=await queueState(c,target);
  const {rows:[{backend}]}=await c.query('SELECT pg_backend_pid() AS backend');
  process.send({checkpoint:'before-second',backend,state});
  await new Promise(()=>{}); // The controller kills this worker with the transaction still open.
}
