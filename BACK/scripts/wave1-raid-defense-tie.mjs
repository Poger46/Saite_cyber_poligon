import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import pg from 'pg';
import {gameTime} from '../src/wave1.mjs';
import {waveActions} from './wave1-test-actions.mjs';

export async function checkDefenseTie(ctx) {
  const {db}=ctx;
  assert.match((await db.query('SELECT current_database() AS name')).rows[0].name,/^qa_recovery_[0-9a-f]{12}$/);
  if(ctx.restart) {
    const {jump}=waveActions(db,ctx.request);
    for(const first of ['revoke','delivery']) {
      await jump((Math.floor(await gameTime(db)/900000)+1)*900000);
      await runCase(ctx,first,jump);
    }
    return;
  }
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

async function runCase({db,request,company,invite,restart},first,setTime) {
  const {me,view,one,due,cmd}=waveActions(db,request);
  const alpha=await company('Альфа · совпадение · '+first),gamma=await company('Гамма · совпадение · '+first);
  const a=await invite(alpha,'tie_alpha_'+first,'OWNER',true),g=await invite(gamma,'tie_gamma_'+first,'OWNER',true);
  const {gateway_id:gateway}=await one('SELECT gateway_id FROM wave1_companies WHERE corporation_id=$1',[gamma.id]);
  await db.query('UPDATE wave1_companies SET born_ms=born_ms-49*3600000::bigint WHERE corporation_id IN ($1,$2)',[alpha.id,gamma.id]);
  await db.query("UPDATE nodes SET created_at=(SELECT min(created_at)-interval '1 second' FROM nodes) WHERE id=$1",[gateway]);
  await cmd(a,'discover');await setTime(await due(alpha));
  await cmd(a,'scan',{gateway});await setTime(await due(alpha));
  await cmd(a,'play');
  for(const node of ['A1','D1','G1','EXIT']) await cmd(a,'move',{node});
  await cmd(a,'decode');await setTime(await due(alpha));
  const quota=(await view(a)).training.allowance;
  const shipment=await cmd(a,'transfer',{amount:10}),transferDue=await due(alpha);
  const send=(body,token)=>request('/wave1/training',body,token);
  const scan=await send({action:'scan-network',gateway,requestId:randomUUID()},g);
  await setTime(scan.due);
  const segment='/wave1/gateways/'+gateway+'/segment';
  const {sessions}= (await request(segment,null,g)).defense;
  assert.equal(sessions.length,1);
  await setTime(transferDue-30000);
  const revoke={action:'revoke-session',gateway,detection:sessions[0].id,requestId:randomUUID()};
  const receipt=await send(revoke,g);
  const deadline=receipt.due;
  if(!restart) assert.equal(transferDue,deadline);

  // The standalone worker uses a running clock. Align its transfer deadline to the
  // accepted revocation deadline before shutdown to remove HTTP scheduling jitter.
  const transferKey=first==='delivery'?'00000000-0000-4000-8000-000000000001':'ffffffff-ffff-4fff-bfff-ffffffffffff';
  await db.query(`UPDATE wave1_training SET state=state || jsonb_build_object('transferId',$2::text,'due',$3::bigint)
    WHERE corporation_id=$1 AND state->>'phase'='transferring'`,[alpha.id,transferKey,deadline]);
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
  await setTime(deadline-(restart?10000:1));
  const pending=await snapshot();
  assert.deepEqual(pending.stocks,[40,40]);assert.equal(pending.reserved,10);
  assert.equal(pending.phase,'transferring');assert.equal(pending.outcome,'pending');
  assert.deepEqual(pending.events,[]);assert.equal(pending.allowance,quota-10);

  if(restart) {
    await recoverAfterDowntime({db,one,restart,setTime,deadline,alpha,gamma,receipt,order});
  } else await setTime(deadline);
  const final=await snapshot();
  assert.deepEqual(final,{...pending,stocks:delivered?[50,30]:[40,40],reserved:0,phase:'known',
    allowance:delivered?quota-10:quota,outcome:'revoked',
    events:delivered?[{amount:10,game_ms:String(deadline),source_id:gamma.id}]:[]});
  await request(segment,null,a,404);
  for(let round=0;round<2;round++) {
    if(restart && round===1) await restart();
    if(!restart) await setTime(deadline+round);
    const replies=await Promise.all([send(revoke,g),send(shipment,a),send(revoke,g),send(shipment,a)]);
    assert.deepEqual(replies,[receipt,{ok:true},receipt,{ok:true}]);
    assert.deepEqual(await snapshot(),final);
  }
  const {revokes}=await one("SELECT count(*)::int AS revokes FROM wave1_defense_ops WHERE company=$1 AND action='revoke-session'",[gamma.id]);
  assert.equal(revokes,1);
  console.log(`PASS raid defense tie${restart?' restart':''}: first=${first}, game_ms=${deadline}, transferId=${order.transfer}, sequence_id=${order.revoke}, Alpha/Gamma=${final.stocks.join('/')}, reserve=10->0, deliveries=${final.events.length}, session revoked, concurrent retries stable`);
}

async function recoverAfterDowntime({db,one,restart,setTime,deadline,alpha,gamma,receipt,order}) {
  const read=()=>one(`SELECT t.state->>'phase' AS phase,(t.state->>'reserved')::int AS reserve,
    t.state->>'transferId' AS transfer,o.sequence_id AS revoke,(t.state->>'due')::bigint AS transfer_due,
    o.due_ms,o.outcome,a.stored_data AS alpha,g.stored_data AS gamma,
    (SELECT count(*)::int FROM wave1_training_events WHERE corporation_id=a.corporation_id AND kind='TRANSFER') AS shipments
    FROM wave1_training t JOIN wave1_companies a USING(corporation_id)
    JOIN wave1_companies g ON g.corporation_id=$2 JOIN wave1_defense_ops o ON o.id=$3
    WHERE a.corporation_id=$1`,[alpha.id,gamma.id,receipt.id]);
  const {before,after}=await restart(async()=>{
    assert.ok(await gameTime(db)<deadline,'worker must exit before the shared deadline');
    const pending=await read();
    assert.deepEqual(pending,{phase:'transferring',reserve:10,transfer:order.transfer,revoke:order.revoke,
      transfer_due:String(deadline),due_ms:String(deadline),outcome:'pending',alpha:40,gamma:40,shipments:0});
    await setTime(deadline+10000);
    assert.ok(await gameTime(db)>deadline);
    assert.deepEqual(await read(),pending);
  });
  // Observe the first settlement via SQL so no player request can perform it.
  const timeout=Date.now()+15000;
  let state=await read();
  while(state.outcome==='pending' && Date.now()<timeout) {
    await delay(100);state=await read();
  }
  const delivered=order.delivers_first;
  assert.deepEqual([state.outcome,state.phase,state.reserve,state.shipments,state.alpha,state.gamma],
    ['revoked','known',0,delivered?1:0,delivered?50:40,delivered?30:40]);
  console.log(`Worker ${before} -> ${after}: pending across deadline while stopped; background settlement at startup verified via SQL`);
}
