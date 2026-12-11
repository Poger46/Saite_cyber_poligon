import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {gameTime} from '../src/wave1.mjs';
import {waveActions} from './wave1-test-actions.mjs';

export async function checkGameBackdoor({db,request,company,invite,restart,restartBeforeDue=false}) {
  const {view,one,jump,due,cmd}=waveActions(db,request);
  const alpha=await company('Альфа · Поддержка'), gamma=await company('Гамма · Поддержка');
  const a=await invite(alpha,'backdoor_alpha','OWNER',true), g=await invite(gamma,'backdoor_gamma','OWNER',true);
  const {gateway_id:gateway,storage_id:storage}=await one('SELECT gateway_id,storage_id FROM wave1_companies WHERE corporation_id=$1',[gamma.id]);
  await db.query("UPDATE nodes SET created_at=(SELECT min(created_at)-interval '1 second' FROM nodes) WHERE id=$1",[gateway]);
  await db.query('UPDATE wave1_companies SET born_ms=born_ms-49*3600000::bigint WHERE corporation_id=ANY($1::uuid[])',[[alpha.id,gamma.id]]);
  const segment=(who,status=200)=>request('/wave1/gateways/'+gateway+'/segment',null,who,status);
  const training=(body,who=a,status=200)=>request('/wave1/training',body,who,status);
  const victory=async()=>{
    await cmd(a,'play');
    for(const node of ['A1','D1','G1','EXIT']) await cmd(a,'move',{node});
    return segment(a);
  };
  await request('/wave1/support',{requestId:randomUUID()},a);
  const fleet=async()=>(await view(a)).training.backdoors;
  const [{id:support}]=(await fleet()).supports;
  const power=(action)=>request('/wave1/recovery',{action,node:support,requestId:randomUUID()},a);
  const denied=async()=>{
    const body=await training({action:'enter-backdoor',gateway,version:(await view(a)).training.version},a,409);
    assert.equal(body.error.code,'BACKDOOR_UNAVAILABLE');
    assert.equal((await segment(a,404)).error.code,'SEGMENT_UNAVAILABLE');
  };
  const verifySlot=async(used,on,active)=>{
    const {supports,links}=await fleet();
    assert.deepEqual(supports,[{id:support,slots:4,used,on}]);
    assert.equal(links.length,used);
    if(used) assert.equal(links[0].active,active);
    return links[0]?.id;
  };
  await denied();
  await cmd(a,'discover');await jump(await due(alpha));
  await cmd(a,'scan',{gateway});await jump(await due(alpha));
  const first=await victory();
  const install=await cmd(a,'install-backdoor',{gateway,support});await training(install);
  await jump(await due(alpha));
  const id=await verifySlot(1,true,true);
  await jump(first.expiresAt);await view(a);await segment(a,404);
  await cmd(a,'enter-backdoor',{gateway});await segment(a);
  await cmd(a,'decode',{gateway,storage});await jump(await due(alpha));
  const transfer=await cmd(a,'transfer',{gateway,storage,amount:10});
  const before=await view(a),victimBefore=await view(g);
  assert.equal(before.reserved,10);
  await power('stop-support');
  assert.equal(await verifySlot(1,false,false),id);
  await denied();
  const cancelled=await training(transfer);
  assert.equal(cancelled.delivered,0);assert.equal(cancelled.reserved,0);assert.equal(cancelled.status,'cancelled');
  assert.equal((await view(a)).reserved,0);
  assert.equal((await view(a)).storedData,before.storedData);
  assert.equal((await view(g)).storedData,victimBefore.storedData);
  assert.deepEqual((await segment(g)).defense.backdoors,[]);
  const scan=await training({action:'scan-network',gateway,requestId:randomUUID()},g);
  await jump(scan.due);
  assert.deepEqual((await segment(g)).defense.backdoors,[{id}]);
  await power('start');
  assert.equal(await verifySlot(1,true,true),id);
  await segment(a,404);
  const actions=(await view(a)).training.actions;
  const enter=await cmd(a,'enter-backdoor',{gateway});const reopened=await segment(a);
  await training(enter);assert.equal((await segment(a)).expiresAt,reopened.expiresAt);
  assert.equal((await view(a)).training.actions,actions);
  const wins=async()=>Number((await one("SELECT count(*) FROM wave1_training_events WHERE corporation_id=$1 AND kind='WIN'",[alpha.id])).count);
  assert.equal(await wins(),1);
  const remove={action:'remove-backdoor',gateway,detection:id,requestId:randomUUID()};
  const removal=await training(remove,g);await jump(removal.due);
  assert.equal((await segment(g)).defense.operation.outcome,'removed');
  assert.deepEqual(await training(remove,g),removal);
  await verifySlot(0,true,false);await denied();
  await victory();assert.equal(await wins(),2);
  console.log('PASS game backdoor: L1 slot 1/4 on, 1/4 off, 1/4 restarted; suspended entry denied; transfer cancelled, reserve 10 -> 0; fresh session without reward; scanned while off, removed, slot 0/4, new victory required');

  const secondSession=await segment(a);
  await cmd(a,'install-backdoor',{gateway,support});await jump(await due(alpha));
  const suspendedId=await verifySlot(1,true,true);
  assert.notEqual(suspendedId,id);
  // Keep the removal and its retries within one action-regeneration interval.
  const quarter=15*60000;
  await jump(quarter*Math.ceil(secondSession.expiresAt/quarter)+60000);
  await cmd(a,'enter-backdoor',{gateway});await segment(a);
  await power('stop-support');
  await denied();
  const detection=await training({action:'scan-network',gateway,requestId:randomUUID()},g);
  await jump(detection.due);
  assert.deepEqual((await segment(g)).defense.backdoors,[{id:suspendedId}]);
  const gammaActions=async()=>(await view(g)).training.actions;
  const beforeRemoval=await gammaActions();
  const command={action:'remove-backdoor',gateway,detection:suspendedId,requestId:randomUUID()};
  const receipt=await training(command,g);
  assert.deepEqual(await training(command,g),receipt);
  assert.equal(await verifySlot(1,false,false),suspendedId);
  assert.equal(await gammaActions(),beforeRemoval-2);
  await jump(receipt.due);
  const defense=(await segment(g)).defense;
  assert.deepEqual(defense.backdoors,[]);
  assert.deepEqual(defense.pending,[]);
  assert.equal(defense.operation.outcome,'removed');
  await verifySlot(0,false,false);
  assert.deepEqual(await training(command,g),receipt);
  const removals=await one("SELECT count(*)::int AS total FROM wave1_defense_ops WHERE company=$1 AND backdoor=$2 AND action='remove-backdoor' AND outcome='removed'",[gamma.id,suspendedId]);
  assert.equal(removals.total,1);
  assert.equal(await gammaActions(),beforeRemoval-2);
  await verifySlot(0,false,false);
  await power('start');
  await verifySlot(0,true,false);await denied();
  assert.equal(await wins(),2);
  await cmd(a,'play');
  for(const node of ['A1','D1','G1']) await cmd(a,'move',{node});
  await segment(a,404);
  await cmd(a,'move',{node:'EXIT'});await segment(a);
  assert.equal(await wins(),3);
  await verifySlot(0,true,false);
  console.log('PASS game backdoor removed while support off: slots 1/4 pending, 0/4 removed, 0/4 powered on; repeats before and after completion return same receipt; 1 removal, 2 actions total; entry 409, segment 404 until new victory, then 200');

  const winningSession=await segment(a);
  await cmd(a,'install-backdoor',{gateway,support});await jump(await due(alpha));
  const replacementId=await verifySlot(1,true,true);
  assert.notEqual(replacementId,suspendedId);
  // Detect the replacement first so it is eligible for a new removal command.
  const rescan=await training({action:'scan-network',gateway,requestId:randomUUID()},g);
  await jump(rescan.due);
  assert.deepEqual((await segment(g)).defense.backdoors,[{id:replacementId}]);
  const actionsBeforeReplay=await gammaActions();
  assert.deepEqual(await training(command,g),receipt);
  assert.equal(await gammaActions(),actionsBeforeReplay);
  assert.equal((await segment(a)).expiresAt,winningSession.expiresAt);
  const afterReplay=(await segment(g)).defense;
  assert.deepEqual(afterReplay.pending,[]);
  assert.deepEqual(afterReplay.backdoors,[{id:replacementId}]);
  assert.equal(await verifySlot(1,true,true),replacementId);

  await jump(winningSession.expiresAt);
  await segment(a,404);
  const winsBeforeEntry=await wins();
  const actionsBeforeEntry=(await view(a)).training.actions;
  await cmd(a,'enter-backdoor',{gateway});
  const newSession=await segment(a);
  assert.ok(newSession.expiresAt>winningSession.expiresAt);
  const readSession=()=>one("SELECT state->>'sessionId' AS id,state->>'viaBackdoor' AS link FROM wave1_training WHERE corporation_id=$1",[alpha.id]);
  const activeRaid=await readSession();
  assert.ok(activeRaid.id);
  assert.equal(activeRaid.link,replacementId);
  assert.equal(await verifySlot(1,true,true),replacementId);
  assert.equal(await wins(),winsBeforeEntry);
  assert.equal((await view(a)).training.actions,actionsBeforeEntry);
  const replacementRemovals=await one("SELECT count(*)::int AS total FROM wave1_defense_ops WHERE company=$1 AND action='remove-backdoor' AND backdoor=$2",[gamma.id,replacementId]);
  assert.equal(replacementRemovals.total,0);
  console.log('PASS game backdoor replaced on same gateway: old removal replay returned original receipt, 0 extra actions and 0 removals for detected replacement; active slot 1/4; winning session expired (404), fresh entry through replacement (200), 0 additional wins');

  const actionsWithSessionOpen=await gammaActions();
  assert.deepEqual(await training(command,g),receipt);
  assert.equal(await gammaActions(),actionsWithSessionOpen);
  const verifyOpenSession=async()=>{
    const current=await segment(a);
    assert.equal(current.gateway,gateway);
    assert.equal(current.expiresAt,newSession.expiresAt);
    assert.deepEqual(await readSession(),activeRaid);
    assert.equal(await verifySlot(1,true,true),replacementId);
    const defense=(await segment(g)).defense;
    assert.deepEqual(defense.pending,[]);
    assert.deepEqual(defense.backdoors,[{id:replacementId}]);
    return current.now;
  };
  const checkedAt=await verifyOpenSession();
  // Pass the deadline a new removal would have had.
  await jump(checkedAt+31000);
  await verifyOpenSession();
  console.log('PASS game backdoor old removal during replacement session: original receipt, 0 Gamma actions spent; same session, expiry and link immediately and after 31s, segment 200, active slot 1/4, no pending removal');

  const startingActions=await gammaActions();
  const newRemoval={action:'remove-backdoor',gateway,detection:replacementId,requestId:randomUUID()};
  const earliestStart=(await segment(g)).now;
  const newReceipt=await training(newRemoval,g);
  const started=await segment(g);
  assert.equal(newReceipt.id,newRemoval.requestId);
  assert.notEqual(newReceipt.id,receipt.id);
  assert.ok(newReceipt.due>=earliestStart+30000 && newReceipt.due<=started.now+30000);
  assert.ok(newSession.expiresAt>newReceipt.due);
  assert.equal(await gammaActions(),startingActions-2);
  assert.deepEqual(await training(command,g),receipt);
  const onlyNewRemoval=[{action:'remove-backdoor',detection:replacementId,due:newReceipt.due}];
  assert.deepEqual((await segment(g)).defense.pending,onlyNewRemoval);
  assert.equal(await gammaActions(),startingActions-2);

  let workers;
  if(restartBeforeDue) {
    // Both the shutdown and the replay must fall inside the original 30 seconds.
    await jump(newReceipt.due-25000);
    workers=await restart(async()=>{
      assert.ok(await gameTime(db)<newReceipt.due-20000);
      await jump(newReceipt.due-20000);
    });
    const restored=await segment(g);
    assert.ok(restored.now<newReceipt.due);
    assert.deepEqual(restored.defense.pending,onlyNewRemoval);
    assert.deepEqual(await training(newRemoval,g),newReceipt);
    const replayed=await segment(g);
    assert.ok(replayed.now<newReceipt.due);
    assert.deepEqual(replayed.defense.pending,onlyNewRemoval);
    assert.equal(await gammaActions(),startingActions-2);
  }
  const restartAcrossDue=restart && !restartBeforeDue;
  const beforeDeadline=restartAcrossDue?10000:1000;
  await jump(newReceipt.due-beforeDeadline);
  const stillOpen=await segment(a);
  assert.ok(stillOpen.now>=newReceipt.due-beforeDeadline && stillOpen.now<newReceipt.due);
  assert.equal(stillOpen.expiresAt,newSession.expiresAt);
  assert.deepEqual(await readSession(),activeRaid);
  assert.equal(await verifySlot(1,true,true),replacementId);
  if(restartAcrossDue) {
    const readRemoval=()=>one(`SELECT o.outcome,b.deleted,t.state->>'sessionId' AS session,t.state->>'viaBackdoor' AS link
      FROM wave1_defense_ops o JOIN wave1_backdoors b ON b.id=o.backdoor
      JOIN wave1_training t ON t.corporation_id=b.company WHERE o.id=$1`,[newReceipt.id]);
    const pending={outcome:'pending',deleted:false,session:activeRaid.id,link:replacementId};
    workers=await restart(async()=>{
      assert.ok(await gameTime(db)<newReceipt.due);
      assert.deepEqual(await readRemoval(),pending);
      await jump(newReceipt.due+5000);
      assert.ok(await gameTime(db)>newReceipt.due);
      assert.deepEqual(await readRemoval(),pending);
    });
    // Observe background completion before a player request can settle the raid.
    const timeout=Date.now()+15000;
    let result=await readRemoval();
    while(result.outcome==='pending' && Date.now()<timeout) {
      await delay(100);
      result=await readRemoval();
    }
    assert.deepEqual(result,{outcome:'removed',deleted:true,session:null,link:null});
  } else {
    await jump(newReceipt.due);
  }
  const completed=await segment(g);
  assert.ok(completed.now>=newReceipt.due && completed.now<newSession.expiresAt);
  if(!restartAcrossDue) assert.ok(completed.now<newReceipt.due+1000);
  assert.deepEqual(completed.defense.operation,{action:'remove-backdoor',outcome:'removed',due:newReceipt.due});
  assert.deepEqual(completed.defense.pending,[]);
  assert.deepEqual(completed.defense.backdoors,[]);
  await denied();
  assert.deepEqual(await readSession(),{id:null,link:null});
  await verifySlot(0,true,false);
  assert.deepEqual(await training(newRemoval,g),newReceipt);
  assert.deepEqual(await training(command,g),receipt);
  const removedLinks=(await db.query("SELECT id,backdoor,outcome FROM wave1_defense_ops WHERE company=$1 AND backdoor=ANY($2::uuid[]) AND action='remove-backdoor' ORDER BY due_ms",[gamma.id,[suspendedId,replacementId]])).rows;
  assert.deepEqual(removedLinks,[
    {id:receipt.id,backdoor:suspendedId,outcome:'removed'},
    {id:newReceipt.id,backdoor:replacementId,outcome:'removed'}
  ]);
  assert.equal(await gammaActions(),startingActions-2);
  if(restartBeforeDue) {
    console.log(`PASS game backdoor early restart: worker ${workers.before} -> ${workers.after}; same receipt and deadline on retry before due; t=29s session open, slot 1/4; t=30s session closed, slot 0/4; one completed removal, 2 actions total`);
  } else if(restartAcrossDue) {
    console.log(`PASS game backdoor restart: worker ${workers.before} -> ${workers.after}; pending offline across deadline; background removal before player requests; session closed, slot 0/4, one removal, identical receipt, 2 actions total including retries`);
  } else {
    console.log('PASS game backdoor pending replacement removal plus old replay: old receipt returned; only new removal pending; t=29s same session and 1/4 slots, t=30s session closed and 0/4 slots, entry denied; 1 new removal, 2 actions total including retries');
  }
}
