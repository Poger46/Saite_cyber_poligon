import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {depositCorporate,withdraw} from '../src/storage-lots.mjs';

export async function checkEquipmentLot({db,request,company,invite,origin,browserRun},unsold=false,variant=null) {
  const one=async(sql,args)=>(await db.query(sql,args)).rows[0];
  assert.match((await one('SELECT current_database() AS name')).name,/^qa_recovery_[0-9a-f]{12}$/);
  const jump=ms=>db.query("UPDATE wave1_clock SET epoch=clock_timestamp()-$1::bigint*interval '1 millisecond'",[ms]);
  const fund=(who,command,status=200)=>request('/wave1/equipment-upgrade',command,who.token,status);
  function payment(node,q,credits,data) {
    return {node,requestId:randomUUID(),priceCredits:q.credits,priceData:q.data,
      previousCredits:q.paidCredits??0,previousData:q.paidData??0,credits,data};
  }
  const meter=node=>one('SELECT corporation_id,equipment_level,upgrade_project,upgrade_basis::int AS basis FROM wave1_meter WHERE node_id=$1',[node]);
  async function participant() {
    const org=await company('Equipment auction '+randomUUID());
    const token=await invite(org,'a'+randomUUID().replaceAll('-','').slice(0,20),'OWNER');
    const who={id:org.id,token,view:async()=>(await request('/me',null,token)).wave};
    await request('/wave1/support',{requestId:randomUUID()},token);
    const start=await who.view();
    await depositCorporate(db,org.id,100-start.storedData,start.recovery.now,'QA_OPENING');
    await db.query('UPDATE wave1_companies SET stored_data=100 WHERE corporation_id=$1',[org.id]);
    await db.query('UPDATE corporations SET credits=10000 WHERE id=$1',[org.id]);
    for(const n of start.recovery.nodes.filter(n=>['gpu','support'].includes(n.kind))) {
      const q=n.upgrade;
      assert.equal((await fund(who,payment(n.id,q,q.credits,q.data))).level,2);
    }
    return who;
  }
  const resale=variant==='relot'||variant==='buyer-default';
  const seller=await participant(),buyer=variant&&!resale?null:await participant();
  const start=await seller.view();
  const plans=[];
  const payments={
    'credits-data':[[1867,0],[0,47]],
    'data-credits':[[0,94],[934,0]],
    mixed:[[1,1],[1,1]]
  }[variant]??[[600,35],[300,15]];
  if(variant==='data-credits') {
    await depositCorporate(db,seller.id,100-start.storedData,start.recovery.now,'QA_OPENING');
    await db.query('UPDATE wave1_companies SET stored_data=100 WHERE corporation_id=$1',[seller.id]);
  }
  for(const [kind,credits,data,paidCredits,paidData] of [['gpu',1867,94,...payments[0]],['support',934,47,...payments[1]]]) {
    const n=start.recovery.nodes.find(n=>n.kind===kind);
    assert.deepEqual([n.upgrade.current.level,n.upgrade.credits,n.upgrade.data],[2,credits,data]);
    const first=payment(n.id,n.upgrade,paidCredits,paidData);
    const receipt=await fund(seller,first);
    assert.equal(receipt.complete,false);
    const project={credits,data,paidCredits,paidData};
    plans.push({kind,id:n.id,project,first,receipt,left:payment(n.id,project,credits-paidCredits,data-paidData)});
  }
  await db.query('UPDATE corporations SET credits=0 WHERE id=$1',[seller.id]);
  async function publish(projects) {
    const {due}=await one('SELECT max(due_ms) AS due FROM wave1_meter WHERE corporation_id=$1',[seller.id]);
    await jump(Number(due)+100);
    const insolvent=await seller.view();
    assert.ok(insolvent.debt>0&&!insolvent.online);
    const {lotId}=await request('/wave1/recovery',{action:'publish',caseId:insolvent.auction.caseId,requestId:randomUUID()},seller.token);
    const bidView=await (buyer??seller).view();
    const lot=bidView.auction.lots.find(l=>l.id===lotId);
    assert.equal(lot.invested,'1400'); // Support purchase and both installed L2 levels.
    const frozen=await seller.view();
    const cardChecks=[];
    for(const p of projects) {
      const asset=lot.assets.find(n=>n.id===p.id);
      assert.deepEqual([asset.kind,asset.level,asset.project],[p.kind,2,p.project]);
      assert.equal((await fund(seller,p.left,409)).error.code,'ASSETS_LOCKED');
      if(buyer) assert.equal((await fund(buyer,p.left,409)).error.code,'LEVEL_CHANGED');
      assert.deepEqual(await fund(seller,p.first),p.receipt);
      if(p.second) assert.deepEqual(await fund(seller,p.second),p.secondReceipt);
      assert.deepEqual((await meter(p.id)).upgrade_project,p.project);
      const {paidCredits,paidData}=p.project;
      cardChecks.push({id:p.id,summary:asset.name+' (внесено '+paidCredits+' кр. и '+paidData+' данных, осталось '+p.left.credits+' кр. и '+p.left.data+' данных)'});
    }
    const locked=await seller.view();
    assert.deepEqual([locked.credits,locked.storedData],[frozen.credits,frozen.storedData]);
    assert.deepEqual(await browserRun({scenario:'equipment-lot-open',origin,token:seller.token,lot:lotId,node:cardChecks}),{locked:2});
    console.log('PASS equipment lot locked: both projects visible in lot and locked in UI and API, old receipts replayed, no new seller debits; lot basis 1400');
    return {lot,locked,caseId:insolvent.auction.caseId};
  }
  let {lot,locked,caseId}=await publish(plans);
  const original=lot;
  let projects=plans;
  if(unsold) {
    const recovered=await checkUnsold({db,one,jump,fund,meter,request,origin,browserRun,seller,plans,lot,locked,variant});
    if(!resale) return;
    projects=await continueProjects({seller,plans,paid:recovered,fund,payment,request,jump});
    const second=await publish(projects);
    assert.notEqual(caseId,second.caseId);
    assert.notEqual(lot.id,second.lot.id);
    ({lot,locked}=second);
  }
  const lotId=lot.id;
  const bid={requestId:randomUUID(),lotId,amount:lot.min_bid};
  const offer=await request('/wave1/bids',{...bid,action:'bid-preview'},buyer.token);
  assert.ok((await request('/wave1/bids',{...bid,action:'bid',forecastToken:offer.forecastToken},buyer.token)).accepted);
  await jump(Number(lot.closes_ms)+100);
  const won=await buyer.view();
  const sold=await seller.view();
  assert.deepEqual(await one('SELECT status,leader,price::text FROM wave1_auction_lots WHERE id=$1',[lotId]),{status:'sold',leader:buyer.id,price:bid.amount});
  assert.equal(BigInt(sold.credits)-BigInt(locked.credits),BigInt(bid.amount));
  if(variant==='buyer-default') {
    const {checkFundedDefault}=await import('./wave1-funded-default.mjs');
    return checkFundedDefault({db,one,jump,fund,payment,meter,request,origin,browserRun,participant,seller,buyer,projects,lot,original});
  }
  for(const p of projects) {
    const inherited=won.recovery.nodes.find(n=>n.id===p.id);
    assert.deepEqual(await meter(p.id),{corporation_id:buyer.id,equipment_level:2,upgrade_project:p.project,basis:0});
    assert.equal(inherited.on,false);
    assert.deepEqual([inherited.upgrade.paidCredits,inherited.upgrade.paidData,inherited.upgrade.credits,inherited.upgrade.data],
      [p.project.paidCredits,p.project.paidData,p.project.credits,p.project.data]);
    const peer=won.recovery.nodes.find(n=>n.id!==p.id&&n.kind===p.kind);
    const fresh=peer.upgrade;
    assert.equal(fresh.current.level,2);
    assert.deepEqual([fresh.credits,fresh.data],p.kind==='gpu'?[2603,131]:[1302,66]);
    assert.deepEqual([fresh.paidCredits??0,fresh.paidData??0],[0,0]);
    assert.ok(!sold.recovery.nodes.some(n=>n.id===p.id));
    assert.equal((await fund(seller,{...p.left,requestId:randomUUID()},409)).error.code,'LEVEL_CHANGED');
    if(p.second) {
      const stale={...p.second,requestId:randomUUID()};
      assert.equal((await fund(buyer,stale,409)).error.code,'FUNDING_CHANGED');
    }
    const {cmd}=await browserRun({scenario:'equipment-finish-l3',origin,token:buyer.token,node:p.id});
    assert.deepEqual({...cmd,requestId:p.left.requestId},p.left);
    const [a,b]=await Promise.all([fund(buyer,cmd),fund(buyer,cmd)]);
    assert.deepEqual(a,b);assert.equal(a.complete,true);assert.equal(a.level,3);
    assert.deepEqual(await meter(p.id),{corporation_id:buyer.id,equipment_level:3,upgrade_project:null,basis:p.project.credits});
    const entries=(await db.query("SELECT corporation_id,count(*)::int AS n,sum(amount)::int AS total FROM economy_transactions WHERE entity_id=$1 AND type='EQUIPMENT_CONTRIBUTION' GROUP BY corporation_id",[p.id])).rows;
    assert.equal(entries.length,2);
    assert.deepEqual(entries.find(e=>e.corporation_id===buyer.id),{corporation_id:buyer.id,n:1,total:-p.left.credits});
    const initialL2=p.kind==='gpu'?600:300;
    assert.deepEqual(entries.find(e=>e.corporation_id===seller.id),{corporation_id:seller.id,n:p.second?3:2,total:-initialL2-p.project.paidCredits});
    console.log(`PASS equipment lot ${p.kind}: fixed ${p.project.credits}/${p.project.data}, seller total ${p.project.paidCredits}/${p.project.paidData}, fresh ${fresh.credits}/${fresh.data}, buyer ${cmd.credits}/${cmd.data} once, installed L3 on original node`);
  }
  const done=await buyer.view();
  const spent=BigInt(won.credits)-BigInt(done.credits),used=won.storedData-done.storedData;
  // The buyer's original nodes can come due while the browser is confirming both commands.
  const interval=[buyer.id,won.recovery.now,done.recovery.now];
  const bills=(await db.query(`SELECT entity_id,amount::int AS amount FROM economy_transactions
    WHERE corporation_id=$1 AND type='NODE_UPKEEP' AND substring(idempotency_key from '([0-9]+)$')::numeric > $2
    AND substring(idempotency_key from '([0-9]+)$')::numeric <= $3`,interval)).rows;
  for(const bill of bills) {
    const oldNode=won.recovery.nodes.find(n=>n.id===bill.entity_id);
    assert.ok(oldNode.on&&!projects.some(p=>p.id===bill.entity_id));
    assert.equal(bill.amount,-{storage:4,gpu:12,support:4}[oldNode.kind]);
  }
  const upkeep=bills.reduce((sum,b)=>sum-b.amount,0);
  const {produced}=await one(`SELECT coalesce(sum(amount),0)::int AS produced FROM wave1_training_events
    WHERE corporation_id=$1 AND kind='PRODUCTION' AND game_ms>$2 AND game_ms<=$3`,interval);
  const credits=projects.reduce((sum,p)=>sum+p.left.credits,0), data=projects.reduce((sum,p)=>sum+p.left.data,0);
  assert.deepEqual([credits,data],variant==='relot'?[1811,86]:[1901,91]);
  assert.equal(spent,BigInt(credits+upkeep));assert.equal(used,data-produced);
  for(const p of projects) {
    const q=done.recovery.nodes.find(n=>n.id===p.id).upgrade;
    assert.deepEqual([q.current.level,q.current.capacity,q.current.upkeep,q.next.level],p.kind==='gpu'?[3,270,18,4]:[3,12,6,4]);
  }
  console.log(`PASS equipment lot completion: bid ${bid.amount}; two browser completions, ${credits} credits and ${data} data in installments; separate upkeep ${upkeep} (${bills.map(b=>-b.amount).join('+')}), production ${produced}; net cash -${spent}, net stock -${used}; one buyer posting per node`);
  if(variant==='relot') {
    const first=await one("SELECT status,assets,leader FROM wave1_auction_lots WHERE id=$1",[original.id]);
    assert.deepEqual([first.status,first.leader,first.assets],['unsold',null,original.assets]);
    const deals=await one("SELECT count(*)::int AS n FROM wave1_auction_lots WHERE corporation_id=$1 AND status='sold'",[seller.id]);
    assert.equal(deals.n,1);
    console.log(`PASS relot completion: first lot still unsold with original snapshot; second lot sold at ${bid.amount}, assumed debt ${lot.assumed_debt}; buyer paid 1811/86 separately to finish both original nodes once`);
  }
}

async function continueProjects({seller,plans,paid,fund,payment,request,jump}) {
  const recover=(action,fields)=>request('/wave1/recovery',{action,requestId:randomUUID(),...fields},seller.token);
  assert.equal(paid.credits,'0');assert.ok(paid.externalData>=90);
  await jump(paid.recovery.now+60000);
  await recover('sell',{amount:90});
  for(const kind of ['gpu','storage','support']) await recover('start',{node:paid.recovery.nodes.find(n=>n.kind===kind).id});
  const before=await seller.view();
  assert.ok(before.online&&before.debt===0);
  assert.equal(before.credits,'90');assert.ok(before.storedData>=5);
  const projects=[];
  for(const p of plans) {
    const credits=p.kind==='gpu'?60:30, data=p.kind==='gpu'?3:2;
    const second=payment(p.id,p.project,credits,data);
    const secondReceipt=await fund(seller,second);
    assert.deepEqual(await fund(seller,second),secondReceipt);
    assert.equal(secondReceipt.complete,false);
    const project={...p.project,paidCredits:p.project.paidCredits+credits,paidData:p.project.paidData+data};
    assert.deepEqual([secondReceipt.level,secondReceipt.paidCredits,secondReceipt.paidData],[2,project.paidCredits,project.paidData]);
    projects.push({...p,second,secondReceipt,project,left:payment(p.id,project,project.credits-project.paidCredits,project.data-project.paidData)});
  }
  const after=await seller.view();
  assert.deepEqual([after.credits,after.storedData,after.debt,after.online],['0',before.storedData-5,0,true]);
  // The next real invoice opens a new bankruptcy case with this zero treasury.
  console.log('PASS relot contributions: gateway sale 90, GPU +60/3, support +30/2, both L2; replays left treasury 0 and stock reduced by 5');
  return projects;
}

async function checkUnsold({db,one,jump,fund,meter,request,origin,browserRun,seller,plans,lot,locked,variant}) {
  const hour=3600000;
  const recover=(action,fields={})=>request('/wave1/recovery',{action,requestId:randomUUID(),...fields},seller.token);
  const outcome=()=>one(`SELECT status,leader,price::text,kit_eligible,
    (SELECT count(*)::int FROM wave1_bids WHERE lot=l.id) AS bids,
    (SELECT count(*)::int FROM economy_transactions WHERE entity_id=l.id AND type IN ('LOT_PURCHASE','LOT_PROCEEDS')) AS transfers
    FROM wave1_auction_lots l WHERE id=$1`,[lot.id]);
  assert.equal(Number(lot.closes_ms)-Number(lot.opened_ms),24*hour);
  await jump(Number(lot.closes_ms)+100);
  const closed=await seller.view();
  const unsold={status:'unsold',leader:null,price:'0',kit_eligible:false,bids:0,transfers:0};
  assert.deepEqual(await outcome(),unsold);
  assert.ok(!closed.auction.lots.some(l=>l.id===lot.id));
  assert.ok(!closed.online&&closed.debt>0);
  assert.deepEqual([closed.credits,closed.storedData],[locked.credits,locked.storedData]);
  async function checkProjects(state) {
    for(const p of plans) {
      const m=await meter(p.id),n=state.recovery.nodes.find(n=>n.id===p.id);
      assert.deepEqual([m.corporation_id,m.equipment_level,m.upgrade_project],[seller.id,2,p.project]);
      assert.deepEqual([n.upgrade.credits,n.upgrade.data,n.upgrade.paidCredits,n.upgrade.paidData],
        [p.project.credits,p.project.data,p.project.paidCredits,p.project.paidData]);
    }
  }
  await checkProjects(closed);
  for(const p of plans) {
    assert.equal((await fund(seller,p.left,409)).error.code,'STORAGE_UNAVAILABLE');
    assert.deepEqual(await fund(seller,p.first),p.receipt);
  }
  console.log(`PASS unsold ownership: 24h, zero bids, no winner, proceeds or kit, both original L2 projects retained, outstanding debt ${closed.debt}`);

  // The next actual gateway tick redeems the owner's debt using the accumulated buffer.
  await jump(closed.recovery.nextGateway+100);
  const paid=await seller.view();
  assert.equal(paid.debt,0);assert.equal(paid.auction.caseId,null);assert.ok(!paid.online);
  const repayment=await one("SELECT count(*)::int AS n,sum(amount)::int AS total FROM economy_transactions WHERE corporation_id=$1 AND type='UPKEEP_REPAYMENT'",[seller.id]);
  assert.deepEqual(repayment,{n:1,total:-closed.debt});
  await checkProjects(paid);
  for(const p of plans) assert.equal((await fund(seller,p.left,409)).error.code,'STORAGE_UNAVAILABLE');
  console.log(`PASS unsold debt: gateway repaid ${closed.debt} once, treasury ${paid.credits}, nodes offline until manual start`);
  if(variant==='relot'||variant==='buyer-default') return paid;
  if(variant) {
    // Keep scheduled bills away from the boundary while testing exact resource amounts.
    await jump(paid.recovery.now+60000);
    for(const kind of ['gpu','storage','support']) await recover('start',{node:paid.recovery.nodes.find(n=>n.kind===kind).id});
    await checkProjects(await seller.view());
    await checkVariations({db,one,fund,meter,origin,browserRun,seller,plans,variant});
    assert.deepEqual(await outcome(),unsold);
    return;
  }

  // Rebuild spendable credits from real gateway sales, then produce the missing stock.
  let state=paid;
  const target=2500;
  for(let i=0;i<24 && Number(state.credits)<target;i++) {
    if(state.externalData===0) {
      await jump(state.recovery.nextGateway+11*hour+100);
      state=await seller.view();
    }
    await recover('sell',{amount:Math.min(state.externalData,target-Number(state.credits))});
    state=await seller.view();
  }
  assert.equal(Number(state.credits),target);
  const gpu=plans.find(p=>p.kind==='gpu'),support=plans.find(p=>p.kind==='support');
  await recover('start',{node:gpu.id});
  await recover('start',{node:state.recovery.nodes.find(n=>n.primary).id});
  await recover('start',{node:support.id});
  state=await seller.view();
  assert.ok(state.online);
  const units=plans.reduce((sum,p)=>sum+p.left.data,0);
  const hours=Math.ceil(Math.max(0,units-state.storedData)/5);
  // Settle well clear of the next bill while both browser confirmations run.
  await jump(state.recovery.now+hours*hour+60000);
  const ready=await seller.view();
  assert.ok(ready.storedData>=units&&ready.debt===0);
  await checkProjects(ready);
  for(const p of plans) {
    const {cmd}=await browserRun({scenario:'equipment-finish-l3',origin,token:seller.token,node:p.id});
    assert.deepEqual({...cmd,requestId:p.left.requestId},p.left);
    const [a,b]=await Promise.all([fund(seller,cmd),fund(seller,cmd)]);
    assert.deepEqual(a,b);assert.equal(a.level,3);assert.ok(a.complete);
    const basis=p.kind==='gpu'?600:300;
    assert.deepEqual(await meter(p.id),{corporation_id:seller.id,equipment_level:3,upgrade_project:null,basis:basis+p.project.credits});
    const entries=await one("SELECT count(*)::int AS n,sum(amount)::int AS total FROM economy_transactions WHERE corporation_id=$1 AND entity_id=$2 AND type='EQUIPMENT_CONTRIBUTION'",[seller.id,p.id]);
    assert.deepEqual(entries,{n:3,total:-basis-p.project.credits});
    console.log(`PASS unsold ${p.kind}: fixed ${p.project.credits}/${p.project.data}, retained ${p.first.credits}/${p.first.data}, owner paid ${cmd.credits}/${cmd.data} once, original node now L3`);
  }
  const done=await seller.view();
  assert.equal(BigInt(ready.credits)-BigInt(done.credits),1901n);
  assert.equal(ready.storedData-done.storedData,91);
  assert.ok(done.online&&done.debt===0);
  assert.deepEqual(await outcome(),unsold);
  console.log(`PASS unsold completion: same owner, actual gateway sales to ${target}, accumulation ${hours}h, balances ${ready.credits}/${ready.storedData} -> ${done.credits}/${done.storedData}; both L3, debt 0`);
}

async function checkVariations({db,one,fund,meter,origin,browserRun,seller,plans,variant}) {
  // Only test balances are set directly. Keep the aggregate stock consistent with its dated lots.
  async function setResources(credits,data) {
    const c=await db.connect();
    try {
      await c.query('BEGIN');
      const {rows:[current]}=await c.query('SELECT stored_data FROM wave1_companies WHERE corporation_id=$1 FOR UPDATE',[seller.id]);
      const delta=data-current.stored_data;
      if(delta>0) await depositCorporate(c,seller.id,delta,0,'QA_OPENING');
      if(delta<0) await withdraw(c,seller.id,-delta);
      await c.query('UPDATE wave1_companies SET stored_data=$2 WHERE corporation_id=$1',[seller.id,data]);
      await c.query('UPDATE corporations SET credits=$2 WHERE id=$1',[seller.id,credits]);
      await c.query('COMMIT');
    } catch(e) {await c.query('ROLLBACK');throw e;} finally {c.release();}
  }
  async function snapshot(id) {
    const state=await seller.view();
    const counts=await one(`SELECT
      (SELECT count(*)::int FROM economy_transactions WHERE entity_id=$1 AND type='EQUIPMENT_CONTRIBUTION') postings,
      (SELECT count(*)::int FROM wave1_recovery_receipts WHERE corporation_id=$2 AND payload->>'node'=$1::text) receipts,
      (SELECT coalesce(sum(corporate_remaining),0)::int FROM wave1_training_events WHERE corporation_id=$2) lots`,[id,seller.id]);
    assert.equal(counts.lots,state.storedData);
    return {credits:state.credits,data:state.storedData,actions:state.training.actions,meter:await meter(id),...counts};
  }
  const {actor}=await one("SELECT actor FROM wave1_recovery_receipts WHERE corporation_id=$1 AND request_id=$2",[seller.id,plans[0].first.requestId]);
  for(const p of plans) {
    const {credits,data}=p.left;
    const shortages=[];
    if(credits>0) shortages.push([1,0]);
    if(data>0) shortages.push([0,1]);
    if(credits>0&&data>0) shortages.push([1,1]);
    for(const [cashGap,dataGap] of shortages) {
      await setResources(credits-cashGap,data-dataGap);
      const before=await snapshot(p.id);
      for(let i=0;i<2;i++) assert.equal((await fund(seller,p.left,409)).error.code,'FUNDING_RESOURCES');
      assert.deepEqual(await snapshot(p.id),before);
    }
    await setResources(credits,data);
    const ready=await snapshot(p.id);
    assert.equal(ready.meter.equipment_level,2);
    assert.deepEqual(ready.meter.upgrade_project,p.project);
    // Alternate two independently confirmed commands and two retries of the identical pending command.
    const shared=variant==='data-credits'||(variant==='mixed'&&p.kind==='support');
    const attempt=shared?{key:'storage-funding:'+actor+':'+seller.id+':'+p.id,cmd:p.left}:undefined;
    const {replies}=await browserRun({scenario:'equipment-double-confirm',origin,token:seller.token,node:p.id,attempt});
    for(const r of replies) assert.deepEqual({...r.cmd,requestId:p.left.requestId},p.left);
    const success=replies.find(r=>r.status===200);
    assert.ok(success?.result.complete&&success.result.level===3);
    if(shared) {
      assert.deepEqual(replies.map(r=>r.status),[200,200]);
      assert.equal(success.cmd.requestId,p.left.requestId);
      assert.deepEqual(replies[0],replies[1]);
    } else {
      assert.notEqual(replies[0].cmd.requestId,replies[1].cmd.requestId);
      assert.equal(replies.find(r=>r.status===409)?.result.error.code,'FUNDING_CHANGED');
    }
    assert.deepEqual(await fund(seller,success.cmd),success.result);
    assert.deepEqual(await fund(seller,p.first),p.receipt);
    const after=await snapshot(p.id);
    assert.deepEqual([after.credits,after.data,after.actions,after.postings,after.receipts],
      ['0',0,ready.actions-1,ready.postings+1,ready.receipts+1]);
    assert.deepEqual(after.meter,{corporation_id:seller.id,equipment_level:3,upgrade_project:null,
      basis:(p.kind==='gpu'?600:300)+p.project.credits});
    console.log(`PASS variant ${variant} ${p.kind}: retained ${p.first.credits}/${p.first.data}, remainder ${credits}/${data}, shortage cases ${JSON.stringify(shortages)} denied twice; tabs ${shared?'shared':'independent'} ${replies.map(r=>r.status).sort()}, one posting, one action, L3`);
  }
  console.log('PASS variant '+variant+' complete: two retained projects and both L3');
}
