import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import {gameTime} from '../src/wave1.mjs';
import {waveActions} from './wave1-test-actions.mjs';

export async function checkDefenseTie(ctx) {
  const {db}=ctx;
  assert.match((await db.query('SELECT current_database() AS name')).rows[0].name,/^qa_recovery_[0-9a-f]{12}$/);
  const clockRead='SELECT floor(extract(epoch FROM (clock_timestamp()-epoch))*1000)::bigint AS ms FROM wave1_clock';
  let now=await gameTime(db);
  const realQuery=pg.Client.prototype.query;
  pg.Client.prototype.query=function(sql,...args) {
    if(sql===clockRead) return realQuery.call(this,'SELECT $1::bigint AS ms',[now]);
    return realQuery.call(this,sql,...args);
  };
  try {
    for(const first of ['revoke','delivery']) {
      now=(Math.floor(now/900000)+1)*900000;
      await runCase(ctx,first,time=>{assert.ok(time>=now);now=time;});
    }
  } finally {pg.Client.prototype.query=realQuery;}
}

async function runCase({db,request,company,invite},first,setTime) {
  const {me,view,one,due,cmd}=waveActions(db,request);
  const alpha=await company('Альфа · совпадение · '+first),gamma=await company('Гамма · совпадение · '+first);
  const a=await invite(alpha,'tie_alpha_'+first,'OWNER',true),g=await invite(gamma,'tie_gamma_'+first,'OWNER',true);
  const {gateway_id:gateway}=await one('SELECT gateway_id FROM wave1_companies WHERE corporation_id=$1',[gamma.id]);
  await db.query('UPDATE wave1_companies SET born_ms=born_ms-49*3600000::bigint WHERE corporation_id IN ($1,$2)',[alpha.id,gamma.id]);
  await db.query("UPDATE nodes SET created_at=(SELECT min(created_at)-interval '1 second' FROM nodes) WHERE id=$1",[gateway]);
  await cmd(a,'discover');setTime(await due(alpha));
  await cmd(a,'scan',{gateway});setTime(await due(alpha));
  await cmd(a,'play');
  for(const node of ['A1','D1','G1','EXIT']) await cmd(a,'move',{node});
  await cmd(a,'decode');setTime(await due(alpha));
  const quota=(await view(a)).training.allowance;
  const shipment=await cmd(a,'transfer',{amount:10}),deadline=await due(alpha);
  const send=(body,token)=>request('/wave1/training',body,token);
  const scan=await send({action:'scan-network',gateway,requestId:randomUUID()},g);
  setTime(scan.due);
  const segment='/wave1/gateways/'+gateway+'/segment';
  const {sessions}= (await request(segment,null,g)).defense;
  assert.equal(sessions.length,1);
  setTime(deadline-30000);
  const revoke={action:'revoke-session',gateway,detection:sessions[0].id,requestId:randomUUID()};
  const receipt=await send(revoke,g);
  assert.equal(receipt.due,deadline);

  // Only the queue order is seeded. The game computed both due times and processes both operations.
  const transferKey=first==='delivery'?'00000000-0000-4000-8000-000000000001':'ffffffff-ffff-4fff-bfff-ffffffffffff';
  await db.query(`UPDATE wave1_training SET state=jsonb_set(state,'{transferId}',to_jsonb($2::text))
    WHERE corporation_id=$1 AND state->>'phase'='transferring'`,[alpha.id,transferKey]);
  const order=await one(`SELECT t.state->>'transferId' AS transfer,o.sequence_id AS revoke,
    (t.state->>'due')::bigint=o.due_ms AS tied,(t.state->>'transferId')::uuid<o.sequence_id AS delivers_first
    FROM wave1_training t JOIN wave1_defense_ops o ON o.id=$2 WHERE t.corporation_id=$1`,[alpha.id,revoke.requestId]);
  const delivered=first==='delivery';
  assert.equal(order.tied,true);assert.equal(order.delivers_first,delivered);
  const snapshot=async()=>{
    const [attacker,defender]=await Promise.all([me(a),me(g)]);
    const events=(await db.query(`SELECT amount,game_ms,source_id FROM wave1_training_events
      WHERE corporation_id=$1 AND kind='TRANSFER' ORDER BY id`,[alpha.id])).rows;
    const {outcome}=await one('SELECT outcome FROM wave1_defense_ops WHERE id=$1',[receipt.id]);
    return {stocks:[attacker.wave.storedData,defender.wave.storedData],reserved:attacker.wave.reserved,
      phase:attacker.wave.training.phase,allowance:attacker.wave.training.allowance,
      actions:[attacker.wave.training.actions,defender.wave.training.actions],
      credits:[attacker.player.personalCredits,attacker.wave.credits,defender.wave.credits],events,outcome};
  };
  setTime(deadline-1);
  const pending=await snapshot();
  assert.deepEqual(pending.stocks,[40,40]);assert.equal(pending.reserved,10);
  assert.equal(pending.phase,'transferring');assert.equal(pending.outcome,'pending');
  assert.deepEqual(pending.events,[]);assert.equal(pending.allowance,quota-10);

  setTime(deadline);
  const final=await snapshot();
  assert.deepEqual(final,{...pending,stocks:delivered?[50,30]:[40,40],reserved:0,phase:'known',
    allowance:delivered?quota-10:quota,outcome:'revoked',
    events:delivered?[{amount:10,game_ms:String(deadline),source_id:gamma.id}]:[]});
  await request(segment,null,a,404);
  for(const time of [deadline,deadline+1]) {
    setTime(time);
    const replies=await Promise.all([send(revoke,g),send(shipment,a),send(revoke,g),send(shipment,a)]);
    assert.deepEqual(replies,[receipt,{ok:true},receipt,{ok:true}]);
    assert.deepEqual(await snapshot(),final);
  }
  const {revokes}=await one("SELECT count(*)::int AS revokes FROM wave1_defense_ops WHERE company=$1 AND action='revoke-session'",[gamma.id]);
  assert.equal(revokes,1);
  console.log(`PASS raid defense tie: first=${first}, game_ms=${deadline}, transferId=${order.transfer}, sequence_id=${order.revoke}, Alpha/Gamma=${final.stocks.join('/')}, reserve=10->0, deliveries=${final.events.length}, session revoked, concurrent retries at T and T+1 stable`);
}
