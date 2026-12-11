import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {request as httpRequest} from 'node:http';
import pg from 'pg';
import {gameTime} from '../src/wave1.mjs';
import {waveActions} from './wave1-test-actions.mjs';
import {queueState} from './wave1-raid-crash-probe.mjs';

export async function checkDefenseTie(ctx) {
  const {db}=ctx;
  assert.match((await db.query('SELECT current_database() AS name')).rows[0].name,/^qa_recovery_[0-9a-f]{12}$/);
  if(ctx.restart) {
    const {jump}=waveActions(db,ctx.request);
    for(const first of ['revoke','delivery']) {
      for(const lost of ctx.crashAfter?['revoke','transfer']:[null]) {
        await jump((Math.floor(await gameTime(db)/900000)+1)*900000);
        await runCase(ctx,first,jump,lost);
      }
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
    const setTime=time=>{assert.ok(time>=now);now=time;};
    const {checkHistoryPagination}=await import('./wave1-history-pagination.mjs');
    if(ctx.reopenHistory) return await checkHistoryPagination(ctx,setTime,true);
    for(const first of ['revoke','delivery']) {
      now=(Math.floor(now/900000)+1)*900000;
      await runCase(ctx,first,setTime);
    }
    await checkHistoryPagination(ctx,setTime,false);
  } finally {pg.Client.prototype.query=realQuery;}
}

async function runCase({db,request,company,invite,origin,restart,crashBetween,crashAfter},first,setTime,lost) {
  const {me,view,one,due,cmd}=waveActions(db,request);
  const suffix=lost?first+'_'+lost:first;
  const alpha=await company('Альфа · совпадение · '+suffix),gamma=await company('Гамма · совпадение · '+suffix);
  const a=await invite(alpha,'tie_alpha_'+suffix,'OWNER',true),g=await invite(gamma,'tie_gamma_'+suffix,'OWNER',true);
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
  const accepted={ok:true,version:shipment.version,status:'pending',requested:10,delivered:0,reserved:10};
  assert.deepEqual(await send(shipment,a),accepted);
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
  const transferReceipt={...accepted,status:delivered?'delivered':'revoked',delivered:delivered?10:0,reserved:0};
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
  await setTime(deadline-(crashAfter?20000:restart?10000:1));
  const pending=await snapshot();
  assert.deepEqual(pending.stocks,[40,40]);assert.equal(pending.reserved,10);
  assert.equal(pending.phase,'transferring');assert.equal(pending.outcome,'pending');
  assert.deepEqual(pending.events,[]);assert.equal(pending.allowance,quota-10);

  if(crashAfter) {
    const isRevoke=lost==='revoke';
    const target={alpha:alpha.id,gamma:gamma.id,operation:receipt.id,deadline,checkpoint:'after-commit',
      commandCompany:isRevoke?gamma.id:alpha.id,command:isRevoke?revoke:shipment};
    await loseCommittedReply({db,origin,crashAfter,target,token:isRevoke?g:a,delivered,
      expectedReceipt:isRevoke?receipt:transferReceipt});
  } else if(restart) {
    await recoverAfterDowntime({db,restart,crashBetween,setTime,deadline,alpha,gamma,receipt,order});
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
    assert.deepEqual(replies,[receipt,transferReceipt,receipt,transferReceipt]);
    assert.deepEqual(await snapshot(),final);
  }
  assert.deepEqual((await view(a)).training.latestTransfer,{command:shipment,receipt:transferReceipt});
  assert.equal((await view(g)).training.latestTransfer,null);
  if(crashAfter && lost==='transfer') {
    const {browserRun}=await import('./copy-browser.mjs');
    const result=await browserRun({origin,token:a,scenario:'transfer-receipt',attempt:{gateway,delivered}});
    assert.deepEqual(result,{command:shipment,receipt:transferReceipt});
    assert.deepEqual(await snapshot(),final);
  }
  const {revokes}=await one("SELECT count(*)::int AS revokes FROM wave1_defense_ops WHERE company=$1 AND action='revoke-session'",[gamma.id]);
  assert.equal(revokes,1);
  const mode=crashAfter?' after-commit':crashBetween?' crash':restart?' restart':'';
  console.log(`PASS raid defense tie${mode}: first=${first}, ${lost?'lost HTTP reply='+lost+', ':''}game_ms=${deadline}, transferId=${order.transfer}, sequence_id=${order.revoke}, Alpha/Gamma=${final.stocks.join('/')}, reserve=10->0, deliveries=${final.events.length}, session revoked, concurrent retries stable`);
  if(!restart) {
    // Keep the new transfer pending at a fixed game time while retrying the old version.
    await cmd(a,'play');
    for(const node of ['A1','D1','G1','EXIT']) await cmd(a,'move',{node});
    await cmd(a,'decode');await setTime(await due(alpha));
    const next=await cmd(a,'transfer',{amount:shipment.amount});
    assert.ok(next.version>shipment.version);
    assert.deepEqual(next,{...shipment,version:next.version});
    const nextReceipt={...accepted,version:next.version};
    const latest=async()=>(await view(a)).training.latestTransfer;
    const transferState=()=>one("SELECT state->>'transferId' AS id,state->>'due' AS due FROM wave1_training WHERE corporation_id=$1",[alpha.id]);
    const active=await transferState();
    assert.ok(active.id && Number(active.due)>deadline);
    const before=await snapshot();
    assert.equal(before.phase,'transferring');
    assert.deepEqual(before.stocks,final.stocks);
    assert.deepEqual(before.events,final.events);
    assert.equal(before.reserved,10);
    assert.deepEqual(await latest(),{command:next,receipt:nextReceipt});

    const historyPath='/wave1/transfer-receipts?companyId='+alpha.id+'&before=';
    const empty={receipts:[],nextBefore:null};
    assert.deepEqual(await request(historyPath+next.version,null,g),empty);
    assert.deepEqual(await request(historyPath+shipment.version,null,a),empty);
    const {browserRun}=await import('./copy-browser.mjs');
    const page=await browserRun({origin,token:a,scenario:'transfer-history',attempt:{
      oldVersion:shipment.version,newVersion:next.version,delivered}});
    assert.deepEqual(page,{receipts:[transferReceipt],nextBefore:null});
    assert.deepEqual(await snapshot(),before);
    assert.deepEqual(await transferState(),active);
    assert.deepEqual(await latest(),{command:next,receipt:nextReceipt});
    console.log(`PASS transfer history UI: ${transferReceipt.status}, delivered=${transferReceipt.delivered}, new reserve=10, no transfer command`);

    const replies=await Promise.all([send(shipment,a),send(next,a),send(shipment,a)]);
    assert.deepEqual(replies,[transferReceipt,nextReceipt,transferReceipt]);
    assert.deepEqual(await snapshot(),before);
    assert.deepEqual(await transferState(),active);
    assert.deepEqual(await latest(),{command:next,receipt:nextReceipt});

    await setTime(Number(active.due));
    const settled=await snapshot();
    assert.deepEqual(settled.stocks,[before.stocks[0]+10,before.stocks[1]-10]);
    assert.equal(settled.reserved,0);
    assert.deepEqual(settled.events,[...before.events,{amount:10,game_ms:active.due,source_id:gamma.id}]);
    assert.deepEqual(await send(next,a),{...nextReceipt,status:'delivered',delivered:10,reserved:0});
    assert.deepEqual(await send(shipment,a),transferReceipt);
    assert.deepEqual(await snapshot(),settled);
    console.log(`PASS historical transfer: old=${shipment.version}/${transferReceipt.status}/${transferReceipt.delivered}, new=${next.version}/pending, active reservation=10, stocks=${before.stocks.join('/')}, after new delivery=${settled.stocks.join('/')}, reserve=0, delivery records=${settled.events.length}`);
  }
}

// Use a fresh socket to distinguish zero response bytes from a truncated response body.
function postOnFreshSocket(origin,token,command) {
  return new Promise(resolve=>{
    const req=httpRequest(new URL('/api/v1/wave1/training',origin),{method:'POST',agent:false,
      headers:{authorization:'Bearer '+token,'content-type':'application/json'},signal:AbortSignal.timeout(25000)},res=>{
      res.resume();resolve({status:res.statusCode});
    });
    req.once('error',e=>resolve({error:e.code,bytes:req.socket?.bytesRead}));
    req.end(JSON.stringify(command));
  });
}

async function loseCommittedReply({db,origin,crashAfter,target,token,delivered,expectedReceipt}) {
  let connection,committed;
  const read=()=>queueState(db,target);
  const {before,after}=await crashAfter(target,()=>{
    connection=postOnFreshSocket(origin,token,target.command);
  },async evidence=>{
    assert.deepEqual(evidence.order,delivered?['delivery','revoke']:['revoke','delivery']);
    assert.deepEqual(evidence.result,expectedReceipt);
    // An independent database connection must already see both results before SIGKILL.
    committed=await read();
    assert.deepEqual([committed.phase,committed.outcome,committed.reserve,committed.alpha,committed.gamma,committed.shipments],
      ['known','revoked',0,delivered?50:40,delivered?30:40,delivered?1:0]);
  },async()=>{
    assert.deepEqual(await connection,{error:'ECONNRESET',bytes:0});
    assert.deepEqual(await read(),committed);
  });
  assert.deepEqual(await read(),committed);
  console.log(`Worker ${before} -> ${after}: COMMIT visible before kill, client received 0 HTTP bytes; durable state identical offline and after restart, expected reply=${JSON.stringify(expectedReceipt)}`);
}

async function recoverAfterDowntime({db,restart,crashBetween,setTime,deadline,alpha,gamma,receipt,order}) {
  const target={alpha:alpha.id,gamma:gamma.id,operation:receipt.id,deadline,deliversFirst:order.delivers_first};
  const read=()=>queueState(db,target);
  const pending={phase:'transferring',reserve:10,transfer:order.transfer,revoke:order.revoke,
    transfer_due:String(deadline),due_ms:String(deadline),outcome:'pending',alpha:40,gamma:40,shipments:0};
  const delivered=order.delivers_first;
  async function inspect(state) {
    assert.deepEqual([state.phase,state.outcome,state.reserve,state.shipments,state.alpha,state.gamma],delivered?
      ['decoded','pending',0,1,50,30]:['known','revoked',0,0,40,40]);
    assert.deepEqual(await read(),pending,'uncommitted first event visible to another connection');
  }
  async function afterKill(backend) {
    const timeout=Date.now()+10000;
    while((await db.query('SELECT pid FROM pg_stat_activity WHERE pid=$1',[backend])).rowCount) {
      assert.ok(Date.now()<timeout,'transaction connection survived SIGKILL');await delay(50);
    }
    assert.deepEqual(await read(),pending,'after crash both operations must be pending again');
  }
  const {before,after}=crashBetween?
    await crashBetween(target,()=>setTime(deadline+10000),inspect,afterKill):
    await restart(async()=>{
    assert.ok(await gameTime(db)<deadline,'worker must exit before the shared deadline');
    assert.deepEqual(await read(),pending);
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
  assert.deepEqual([state.outcome,state.phase,state.reserve,state.shipments,state.alpha,state.gamma],
    ['revoked','known',0,delivered?1:0,delivered?50:40,delivered?30:40]);
  console.log(`Worker ${before} -> ${after}: ${crashBetween?'first event verified inside transaction, killed before second, rollback observed':'pending across deadline while stopped'}; background settlement at startup verified via SQL`);
}
