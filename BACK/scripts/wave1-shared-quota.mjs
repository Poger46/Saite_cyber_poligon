import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {waveActions} from './wave1-test-actions.mjs';

export async function checkSharedQuota({db,request,company,invite}) {
  const {view,one,jump,due,cmd}=waveActions(db,request);
  const gamma=await company('Гамма · Квота');
  const defender=await invite(gamma,'quota_gamma','OWNER',true);
  const {gateway_id:gateway,storage_id:storage}=await one('SELECT gateway_id,storage_id FROM wave1_companies WHERE corporation_id=$1',[gamma.id]);
  const attackers=[];
  for(const name of ['Альфа','Бета','Контур']) {
    const corp=await company(name+' · Квота');
    const token=await invite(corp,'quota_runner_'+attackers.length,'OWNER',true);
    attackers.push({corp,token,name});
  }
  await db.query('UPDATE wave1_companies SET born_ms=born_ms-49*3600000::bigint WHERE corporation_id=ANY($1::uuid[])',
    [[gamma.id,...attackers.map(p=>p.corp.id)]]);
  await db.query("UPDATE nodes SET created_at=(SELECT min(created_at)-interval '1 second' FROM nodes) WHERE id=$1",[gateway]);
  async function advanceAll() {
    await jump(Math.max(...await Promise.all(attackers.map(p=>due(p.corp)))));
  }
  for(const action of ['discover','scan']) {
    await Promise.all(attackers.map(p=>cmd(p.token,action,action==='scan'?{gateway}:{})));
    await advanceAll();
  }
  for(const p of attackers) {
    await cmd(p.token,'play');
    for(const node of ['A1','D1','G1','EXIT']) await cmd(p.token,'move',{node});
    await cmd(p.token,'decode',{gateway,storage});
  }
  await advanceAll();
  for(const p of attackers) {
    const t=(await view(p.token)).training;
    assert.deepEqual([t.phase,t.capQuota,t.allowance,t.availableStock],['decoded',20,20,40]);
    p.body={action:'transfer',version:t.version,amount:10,gateway,storage};
    p.actions=t.actions;
  }
  const post=(p,status=200)=>request('/wave1/training',p.body,p.token,status);
  const defense=body=>request('/wave1/training',body,defender);
  const events=async()=>(await db.query("SELECT corporation_id,amount,game_ms FROM wave1_training_events WHERE kind='TRANSFER' AND source_id=$1 ORDER BY game_ms,id",[gamma.id])).rows;
  async function checkQuota(available,holders,delivered) {
    const deliveredRows=await events();
    assert.deepEqual(deliveredRows.map(r=>[r.corporation_id,r.amount]),delivered.map(p=>[p.corp.id,10]));
    assert.equal((await view(defender)).storedData,40-delivered.length*10);
    for(const p of attackers) {
      const w=await view(p.token);
      assert.equal(w.training.allowance,available);
      assert.equal(w.reserved,holders.includes(p)?10:0);
      assert.equal(w.storedData,delivered.includes(p)?50:40);
    }
  }
  const replies=await Promise.all(attackers.map(p=>post(p,[200,409])));
  const granted=attackers.filter((_,i)=>replies[i].status==='pending');
  const denied=attackers.filter((_,i)=>replies[i].error?.code==='TRANSFER_UNAVAILABLE');
  assert.equal(granted.length,2);assert.equal(denied.length,1);
  const [cancelled,uninterrupted]=granted,[waiting]=denied;
  for(const p of granted) assert.equal(replies[attackers.indexOf(p)].reserved,10);
  assert.equal((await view(waiting.token)).training.actions,waiting.actions);
  await checkQuota(0,granted,[]);

  const scan=await defense({action:'scan-network',gateway,requestId:randomUUID()});await jump(scan.due);
  await view(defender);
  const {id:detection}=await one('SELECT id FROM wave1_detected_sessions WHERE company=$1 AND attacker=$2',[gamma.id,cancelled.corp.id]);
  const revoke={action:'revoke-session',gateway,detection,requestId:randomUUID()};
  const closing=await defense(revoke);
  const firstDelivery=await due(uninterrupted.corp);
  assert.ok(closing.due<Math.min(firstDelivery,await due(cancelled.corp)));
  await checkQuota(0,granted,[]);
  await jump(closing.due);
  await view(defender);
  await checkQuota(10,[uninterrupted],[]);
  const revoked={ok:true,version:cancelled.body.version,status:'revoked',requested:10,delivered:0,reserved:0};
  assert.deepEqual(await post(cancelled),revoked);
  assert.deepEqual(await defense(revoke),closing);
  const pending=await post(waiting);
  assert.deepEqual(pending,{ok:true,version:waiting.body.version,status:'pending',requested:10,delivered:0,reserved:10});
  assert.deepEqual(await post(waiting),pending);
  await checkQuota(0,[uninterrupted,waiting],[]);
  const secondDelivery=await due(waiting.corp);
  assert.ok(firstDelivery<secondDelivery);
  await jump(firstDelivery);await view(defender);
  await checkQuota(0,[waiting],[uninterrupted]);
  await jump(secondDelivery);await view(defender);
  for(const p of [uninterrupted,waiting]) {
    assert.deepEqual(await post(p),{ok:true,version:p.body.version,status:'delivered',requested:10,delivered:10,reserved:0});
  }
  assert.deepEqual(await post(cancelled),revoked);
  await checkQuota(0,[],[uninterrupted,waiting]);
  const fresh={...waiting.body,version:(await view(waiting.token)).training.version};
  assert.equal((await request('/wave1/training',fresh,waiting.token,409)).error.code,'TRANSFER_UNAVAILABLE');
  const day=24*3600000;
  for(const [offset,expected] of [[firstDelivery-10000,0],[firstDelivery,10],[secondDelivery,20]]) {
    await jump(day+offset);
    assert.equal((await view(waiting.token)).training.allowance,expected);
  }
  console.log(`PASS shared quota: ${cancelled.name} and ${uninterrupted.name} reserved 10 each, ${waiting.name} denied; revocation freed 10, retry accepted; Gamma 40->20, two deliveries, no reservations, rolling allowance 0/10/20`);
}
