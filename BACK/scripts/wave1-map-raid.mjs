import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {browserRun} from './copy-browser.mjs';
import {waveActions} from './wave1-test-actions.mjs';

export async function checkMapRaid({db,request,company,invite,origin}) {
  const {me,one,jump}=waveActions(db,request);
  const alpha=await company('Альфа · Рейд'), gamma=await company('Гамма · Рейд');
  const owner=await invite(alpha,'map_raid_director','OWNER');
  const token=await invite(alpha,'map_raid_alpha','MEMBER',true);
  const defender=await invite(gamma,'map_raid_gamma','OWNER');
  const {gateway_id:gateway,storage_id:storage}=await one('SELECT gateway_id,storage_id FROM wave1_companies WHERE corporation_id=$1',[gamma.id]);
  // Only the two QA companies are aged out of new-company protection.
  await db.query('UPDATE wave1_companies SET born_ms=born_ms-49*3600000::bigint WHERE corporation_id IN ($1,$2)',[alpha.id,gamma.id]);
  await db.query("UPDATE nodes SET difficulty=2,created_at=(SELECT min(created_at)-interval '1 second' FROM nodes) WHERE id=$1",[gateway]);
  const player=(await me(token)).player.id;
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
  try { ({commands}=await browserRun({origin,token,scenario:'map-raid',attempt:{gateway,storage}})); }
  finally {running=false;await clock;}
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
}
