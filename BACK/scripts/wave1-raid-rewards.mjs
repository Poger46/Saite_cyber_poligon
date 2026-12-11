import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {waveActions} from './wave1-test-actions.mjs';

export async function checkRaidRewards({db,request,company,invite}) {
  const {me,view,one,jump,due,cmd}=waveActions(db,request);
  const alpha=await company('Альфа · Награды');
  const gamma=await company('Гамма · Награды');
  const beta=await company('Бета · Награды');
  const owner=await invite(alpha,'reward_owner','OWNER');
  const token=await invite(alpha,'reward_runner','MEMBER',true);
  const player=(await me(token)).player.id;
  const member=(await me(owner)).corporation.members.find(m=>m.id===player);
  await request('/corporations/members/'+player+'/payroll',{version:member.payroll_version,hack_credit_pct:25},owner,200,'PATCH');
  const gateway=async corp=>(await one('SELECT gateway_id FROM wave1_companies WHERE corporation_id=$1',[corp.id])).gateway_id;
  const g=await gateway(gamma),b=await gateway(beta);
  await db.query('UPDATE nodes SET difficulty=2 WHERE id IN ($1,$2)',[g,b]);
  await db.query('INSERT INTO node_discoveries(corporation_id,node_id) VALUES($1,$2),($1,$3)',[alpha.id,g,b]);
  await db.query('UPDATE wave1_companies SET external_data=40 WHERE corporation_id=$1',[alpha.id]);
  const wins=async()=>(await db.query(`SELECT win_target,win_level,amount,personal FROM wave1_training_events
    WHERE corporation_id=$1 AND kind='WIN' ORDER BY id`,[alpha.id])).rows;
  const balance=async()=>{
    const state=await me(token);
    const ledger=state.corporation.transactions.filter(e=>e.type==='INCIDENT_REWARD').map(e=>Number(e.amount));
    return {player:Number(state.player.personalCredits),treasury:Number(state.wave.credits),ledger:ledger.sort((a,b)=>a-b)};
  };
  const replay=body=>request('/wave1/training',body,token);
  const initial=await balance(),expected=[];
  async function win(target,level,total,changeLevel=false) {
    await cmd(token,'scan',{gateway:target});await jump(await due(alpha));
    await cmd(token,'play');
    if(changeLevel) await db.query('UPDATE nodes SET difficulty=3 WHERE id=$1',[target]);
    assert.equal((await view(token)).training.rewardLevel,level);
    for(const node of ['A1','D1','G1']) await cmd(token,'move',{node});
    const body={action:'move',node:'EXIT',version:(await view(token)).training.version};
    await Promise.all([replay(body),replay(body)]);
    await replay(body);
    expected.push({win_target:target,win_level:level,amount:total,personal:total/4});
    assert.deepEqual(await wins(),expected);
    const fund=expected.reduce((sum,w)=>sum+w.amount,0);
    assert.deepEqual(await balance(),{player:initial.player+fund/4,treasury:initial.treasury+3*fund/4,
      ledger:expected.filter(w=>w.amount>0).map(w=>3*w.amount/4).sort((a,b)=>a-b)});
    return body;
  }
  const first=await win(g,2,600);
  await win(g,2,300);
  await win(g,2,0);
  await win(b,2,600,true);
  const span=await one("SELECT min(game_ms) AS first,max(game_ms) AS last FROM wave1_training_events WHERE corporation_id=$1 AND kind='WIN'",[alpha.id]);
  assert.ok(Number(span.last)-Number(span.first)<15*60000);
  const before=await balance();
  await replay(first);
  assert.deepEqual(await balance(),before);
  assert.deepEqual(await wins(),expected);
  // Restore the old event format on the fixture and verify migration preserves both target histories.
  await db.query("UPDATE wave1_training_events SET win_level=NULL,win_target=NULL WHERE corporation_id=$1 AND kind='WIN'",[alpha.id]);
  const migration=await readFile(new URL('../sql/024_raid_rewards.sql',import.meta.url),'utf8');
  await db.query(migration);await db.query(migration);
  assert.deepEqual(await wins(),expected);
  await jump(Number(span.last)+15*60000);
  await win(b,3,900);
  console.log('PASS raid rewards: Gamma L2 600/300/0, Beta L2 600 after changing to L3 mid-raid; first four within 15 minutes; wallet +375, treasury +1125; concurrent and delayed replays safe; migrated histories match; next Beta L3 900 after cooldown');
}
