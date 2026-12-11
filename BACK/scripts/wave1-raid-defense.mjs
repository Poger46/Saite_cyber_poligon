import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {waveActions} from './wave1-test-actions.mjs';
import {browserRun} from './copy-browser.mjs';
import {gameTime} from '../src/wave1.mjs';

export async function checkRaidDefense({db,request,company,invite,origin}) {
  const {me,view,one,jump,due,cmd,access}=waveActions(db,request);
  const quarter=900000;
  await jump((Math.floor(await gameTime(db)/quarter)+1)*quarter);
  const alpha=await company('Альфа · Защита'),gamma=await company('Гамма · Защита');
  const a=await invite(alpha,'defense_alpha','OWNER',true),g=await invite(gamma,'defense_gamma','OWNER',true);
  const guest=await invite(gamma,'defense_observer','MEMBER');
  const {gateway_id:gateway}=await one('SELECT gateway_id FROM wave1_companies WHERE corporation_id=$1',[gamma.id]);
  await db.query('UPDATE wave1_companies SET born_ms=born_ms-49*3600000::bigint WHERE corporation_id IN ($1,$2)',[alpha.id,gamma.id]);
  await db.query("UPDATE nodes SET created_at=(SELECT min(created_at)-interval '1 second' FROM nodes) WHERE id=$1",[gateway]);
  await cmd(a,'discover');await jump(await due(alpha));await cmd(a,'scan',{gateway});await jump(await due(alpha));
  const path='/wave1/training',segment='/wave1/gateways/'+gateway+'/segment';
  await access(alpha,a);
  const shipment=await cmd(a,'transfer',{amount:10}),deliveryDue=await due(alpha);
  const start=await view(a),victim=await view(g);
  assert.equal(start.reserved,10);
  assert.deepEqual((await request(segment,null,g)).defense.sessions,[]);
  assert.equal((await request(segment,null,guest)).defense,undefined);
  const forged={action:'revoke-session',gateway,detection:randomUUID(),requestId:randomUUID()};
  await request(path,forged,guest,403);await request(path,forged,a,403);await request(path,forged,g,409);
  let running=true;
  const clock=(async()=>{
    while(running) {
      const scan=await one("SELECT due_ms FROM wave1_defense_ops WHERE company=$1 AND action='scan-network' AND outcome='pending'",[gamma.id]);
      if(scan) {await jump(Number(scan.due_ms));return;}
      await delay(150);
    }
  })();
  let commands;
  try {({commands}=await browserRun({origin,token:g,scenario:'raid-defense',attempt:{gateway}}));}
  finally {running=false;await clock;}
  assert.deepEqual(commands.map(p=>p.action),['scan-network','revoke-session']);
  const [scan,revoke]=commands,post=body=>request(path,body,g);
  const receipt=await post(revoke);
  assert.ok(receipt.due<deliveryDue);
  assert.equal((await view(a)).reserved,10);
  assert.deepEqual(await Promise.all([post(revoke),post(revoke)]),[receipt,receipt]);
  await jump(receipt.due);
  const canceled=await view(a);
  assert.equal(canceled.training.phase,'known');assert.equal(canceled.reserved,0);
  assert.equal(canceled.storedData,start.storedData);
  assert.equal((await view(g)).storedData,victim.storedData);
  const defense=(await request(segment,null,g)).defense;
  assert.deepEqual(defense.sessions,[]);assert.equal(defense.operation.outcome,'revoked');
  await request(segment,null,a,404);
  await jump(deliveryDue+1);
  await Promise.all([post(scan),post(revoke),request(path,shipment,a),me(a),me(g)]);
  assert.deepEqual(await post(revoke),receipt);
  const after=await view(a), defended=await view(g);
  assert.equal(after.reserved,0);assert.equal(after.storedData,start.storedData);
  assert.equal(defended.storedData,victim.storedData);
  assert.equal(defended.training.actions,victim.training.actions-3);
  assert.equal(after.training.allowance,start.training.allowance+10);
  const events=async()=>one("SELECT count(*) FILTER(WHERE kind='WIN')::int AS wins,count(*) FILTER(WHERE kind='TRANSFER')::int AS shipments FROM wave1_training_events WHERE corporation_id=$1",[alpha.id]);
  assert.deepEqual(await events(),{wins:1,shipments:0});
  assert.equal((await one('SELECT count(*)::int AS n FROM wave1_defense_ops WHERE company=$1',[gamma.id])).n,2);
  console.log(`PASS raid defense: Gamma ${defended.storedData}, Alpha ${after.storedData}, reserve 10->0, quota +10, 0 deliveries, one win; repeated scan/revocation/shipment preserved balances and 3 actions charged`);

  await access(alpha,a);
  await request(path,{...revoke,requestId:randomUUID()},g,409);
  await cmd(a,'transfer',{amount:10});
  const nextDue=await due(alpha);
  const secondScan=await post({...scan,requestId:randomUUID()});
  await jump(secondScan.due);const {sessions}=(await request(segment,null,g)).defense;
  assert.equal(sessions.length,1);assert.notEqual(sessions[0].id,revoke.detection);
  await jump(nextDue-15000);
  const late=await post({...revoke,requestId:randomUUID(),detection:sessions[0].id});
  assert.ok(late.due>nextDue);
  await jump(late.due);
  const settled=await view(a);
  assert.equal(settled.reserved,0);assert.equal(settled.storedData,start.storedData+10);
  assert.equal((await view(g)).storedData,victim.storedData-10);
  assert.deepEqual(await events(),{wins:2,shipments:1});
  assert.equal((await request(segment,null,g)).defense.operation.outcome,'revoked');
  console.log('PASS late revocation: one delivery before session closed, old detection cannot affect fresh session');
}
