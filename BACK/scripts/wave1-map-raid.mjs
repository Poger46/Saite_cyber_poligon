import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {browserRun} from './copy-browser.mjs';
import {waveActions} from './wave1-test-actions.mjs';
import {gameTime} from '../src/wave1.mjs';

export async function checkMapRaid({db,request,company,invite,origin,buyMemory=false}) {
  const {me,one,jump,cmd,due}=waveActions(db,request);
  if(buyMemory) await jump((Math.floor(await gameTime(db)/900000)+1)*900000);
  const alpha=await company('Альфа · Рейд'), gamma=await company('Гамма · Рейд');
  const owner=await invite(alpha,'map_raid_director','OWNER');
  const token=await invite(alpha,'map_raid_alpha','MEMBER',true);
  const defender=await invite(gamma,'map_raid_gamma','OWNER');
  const {gateway_id:gateway,gpu_id:gpu,storage_id:storage}=await one('SELECT gateway_id,gpu_id,storage_id FROM wave1_companies WHERE corporation_id=$1',[gamma.id]);
  // Only the two QA companies are aged out of new-company protection.
  await db.query('UPDATE wave1_companies SET born_ms=born_ms-49*3600000::bigint WHERE corporation_id IN ($1,$2)',[alpha.id,gamma.id]);
  await db.query("UPDATE nodes SET difficulty=2,created_at=(SELECT min(created_at)-interval '1 second' FROM nodes) WHERE id=$1",[gateway]);
  const player=(await me(token)).player.id;
  if(buyMemory) {
    // Start with an empty warehouse so FIFO can only spend the lot brought back from Gamma.
    const empty=await one(`WITH opening AS (
      UPDATE wave1_training_events SET corporate_remaining=0
      WHERE corporation_id=$1 AND kind='OPENING' AND corporate_remaining=amount RETURNING amount
    ) UPDATE wave1_companies SET stored_data=stored_data-(SELECT sum(amount) FROM opening)
      WHERE corporation_id=$1 RETURNING stored_data`,[alpha.id]);
    assert.equal(empty.stored_data,0);
  }
  const member=(await me(owner)).corporation.members.find(m=>m.id===player);
  await request('/corporations/members/'+player+'/payroll',{version:member.payroll_version,hack_credit_pct:25},owner,200,'PATCH');
  const start=await me(token), victim=await me(defender);
  let running=true;
  const advance=async()=>{
    const jumped=new Set();
    while(running) {
      const state=(await one('SELECT state FROM wave1_training WHERE corporation_id=$1',[alpha.id]))?.state;
      if(state && ['scanning','decrypting','transferring'].includes(state.phase) && !jumped.has(state.version)) {
        if(state.phase==='transferring') assert.equal(state.reserved,10);
        jumped.add(state.version);
        await jump(state.due);
      }
      await delay(200);
    }
  };
  let commands;
  const clock=advance();
  try { ({commands}=await browserRun({origin,token,scenario:'map-raid',attempt:{gateway,gpu,storage}})); }
  finally {running=false;await clock;}
  console.log('PASS map target before entry: GPU replaced by storage at the gateway; only the storage card selected after victory');
  console.log('PASS map target during session: GPU then storage opened directly; selection sent no training commands');
  assert.deepEqual(commands.map(c=>c.action),['move','decode','transfer']);
  for(const body of commands.slice(1)) assert.deepEqual([body.gateway,body.storage],[gateway,storage]);
  assert.equal(commands[2].amount,10);
  const snapshot=async()=>{
    const end=await me(token), target=await me(defender);
    const events=(await db.query("SELECT kind,amount,personal,source_id FROM wave1_training_events WHERE corporation_id=$1 AND kind IN ('TRANSFER','WIN') ORDER BY kind",[alpha.id])).rows;
    const ledger=end.corporation.transactions.filter(e=>e.type==='INCIDENT_REWARD');
    return {player:Number(end.player.personalCredits)-Number(start.player.personalCredits),
      treasury:Number(end.wave.credits)-Number(start.wave.credits),ledger:ledger.map(e=>Number(e.amount)),
      alpha:end.wave.storedData,gamma:target.wave.storedData,reserved:end.wave.reserved,events};
  };
  const before=await snapshot();
  assert.deepEqual(before,{player:150,treasury:450,ledger:[450],alpha:start.wave.storedData+10,gamma:victim.wave.storedData-10,reserved:0,
    events:[{kind:'TRANSFER',amount:10,personal:0,source_id:gamma.id},{kind:'WIN',amount:600,personal:150,source_id:null}]});
  for(const body of commands) await Promise.all([request('/wave1/training',body,token),request('/wave1/training',body,token)]);
  assert.deepEqual(await snapshot(),before);
  console.log(`PASS map raid: Alpha ${start.wave.storedData}->${before.alpha}, Gamma ${victim.wave.storedData}->${before.gamma}; browser discovery, route, segment, decode and delivery; one WIN 600 (150+450), one transfer 10, reserve 0 after concurrent replays`);
  if(!buyMemory) {
    const peer=await invite(alpha,'disconnect_peer','MEMBER',true);
    const transfer=await cmd(token,'transfer',{gateway,storage,amount:10});
    const pending=await me(token);
    assert.equal(pending.wave.reserved,10);
    assert.equal((await me(peer)).wave.training.canDisconnect,false);
    await request('/wave1/training',{action:'disconnect',version:pending.wave.training.version},peer,403);
    const disconnect=await browserRun({origin,token,scenario:'disconnect-raid',phase:'segment',attempt:{gateway}});
    const ended=await me(token);
    assert.equal(ended.wave.training.actions,pending.wave.training.actions);
    assert.equal(ended.wave.training.segment,null);
    assert.equal(ended.wave.reserved,0);
    assert.deepEqual(await snapshot(),before);
    const cancelled=await request('/wave1/training',transfer,token);
    assert.deepEqual([cancelled.status,cancelled.delivered,cancelled.reserved],['cancelled',0,0]);
    await request('/wave1/gateways/'+gateway+'/segment',null,token,404);
    // Start a new connection to the same gateway. A late retry must not close it.
    await db.query('UPDATE wave1_companies SET external_data=20 WHERE corporation_id=$1',[alpha.id]);
    await cmd(token,'scan',{gateway});await jump(await due(alpha));await cmd(token,'play');
    for (const node of ['A1','D1','G1','EXIT']) await cmd(token,'move',{node});
    const open=await request('/wave1/gateways/'+gateway+'/segment',null,token);
    await request('/wave1/training',disconnect,token);
    assert.equal((await request('/wave1/gateways/'+gateway+'/segment',null,token)).expiresAt,open.expiresAt);
    const closeMap=await browserRun({origin,token,scenario:'disconnect-raid',phase:'map',attempt:{gateway}});
    await request('/wave1/training',closeMap,token);
    await request('/wave1/gateways/'+gateway+'/segment',null,token,404);
    assert.ok((await me(token)).nodes.some(n=>n.id===storage));
    console.log('PASS disconnect: segment confirmation dismissed then accepted, 10 places released, balances and actions preserved, peer denied, old replay leaves new session open, map button closes it');
    return;
  }

  const resources=async()=>{
    const {wave,player:actor}=await me(token);
    const lot=await one(`SELECT count(*)::int AS lots,sum(corporate_remaining)::int AS remaining
      FROM wave1_training_events WHERE corporation_id=$1 AND kind='TRANSFER' AND source_id=$2`,[alpha.id,gamma.id]);
    const {count}=await one("SELECT count(*)::int FROM wave1_training_events WHERE corporation_id=$1 AND player_id=$2 AND kind='MEMORY'",[alpha.id,player]);
    return {stock:wave.storedData,reserved:wave.reserved,credits:Number(actor.personalCredits),actions:wave.training.actions,
      cap:wave.training.cap,memory:wave.training.memory,treasury:wave.credits,gamma:(await me(defender)).wave.storedData,lot,installs:count};
  };
  const delivered=await resources();
  assert.equal(delivered.stock,10);
  assert.deepEqual(delivered.lot,{lots:1,remaining:10});
  assert.equal(delivered.memory,false);
  assert.equal(delivered.cap,20);
  assert.equal(delivered.installs,0);
  const command=await browserRun({origin,token,scenario:'raid-memory-request'});
  const send=(body,as)=>request('/wave1/training',body,as);
  assert.equal(command.action,'request-memory');
  await send(command,token);
  const director=await me(owner);
  assert.deepEqual(director.wave.training.pendingMemory.map(r=>r.id),[command.requestId]);
  assert.deepEqual(await resources(),delivered);
  const approve=await browserRun({origin,token:owner,scenario:'raid-memory-approve',attempt:{requestId:command.requestId},change:{token}});
  assert.deepEqual(approve,{action:'approve-memory',requestId:command.requestId});
  const installed={...delivered,stock:0,credits:delivered.credits-300,actions:delivered.actions-1,
    lot:{lots:1,remaining:0},cap:22,memory:true,installs:1};
  assert.deepEqual(await resources(),installed);
  await Promise.all([send(approve,owner),send(approve,owner)]);
  await send(commands[2],token);
  assert.deepEqual(await resources(),installed);
  const approvals=(await me(owner)).wave.training.recentApprovals;
  assert.equal(approvals.length,1);
  assert.deepEqual([approvals[0].id,approvals[0].applicantId,approvals[0].approvedById],[command.requestId,player,director.player.id]);
  console.log('PASS raid memory: Alpha 0 -> 10 -> 10 pending -> 0 approved, exactly one Gamma lot consumed, credits -300, actions -1, cap 20 -> 22; director recorded once, approval and transfer replays preserved balances and installation');
}
