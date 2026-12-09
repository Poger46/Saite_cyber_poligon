import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {depositCorporate} from '../src/storage-lots.mjs';

export async function checkEquipmentLot({db,request,company,invite,origin,browserRun}) {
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
  const seller=await participant(),buyer=await participant();
  const start=await seller.view();
  const plans=[];
  for(const [kind,credits,data,paidCredits,paidData] of [['gpu',1867,94,600,35],['support',934,47,300,15]]) {
    const n=start.recovery.nodes.find(n=>n.kind===kind);
    assert.deepEqual([n.upgrade.current.level,n.upgrade.credits,n.upgrade.data],[2,credits,data]);
    const first=payment(n.id,n.upgrade,paidCredits,paidData);
    const receipt=await fund(seller,first);
    assert.equal(receipt.complete,false);
    const project={credits,data,paidCredits,paidData};
    plans.push({kind,id:n.id,project,first,receipt,left:payment(n.id,project,credits-paidCredits,data-paidData)});
  }
  await db.query('UPDATE corporations SET credits=0 WHERE id=$1',[seller.id]);
  const {due}=await one('SELECT max(due_ms) AS due FROM wave1_meter WHERE corporation_id=$1',[seller.id]);
  await jump(Number(due)+100);
  const insolvent=await seller.view();
  assert.ok(insolvent.debt>0&&!insolvent.online);
  const {lotId}=await request('/wave1/recovery',{action:'publish',caseId:insolvent.auction.caseId,requestId:randomUUID()},seller.token);
  const bidView=await buyer.view();
  const lot=bidView.auction.lots.find(l=>l.id===lotId);
  assert.equal(lot.invested,'1400'); // Support purchase and both installed L2 levels.
  const frozen=await seller.view();
  const cardChecks=[];
  for(const p of plans) {
    const asset=lot.assets.find(n=>n.id===p.id);
    assert.deepEqual([asset.kind,asset.level,asset.project],[p.kind,2,p.project]);
    assert.equal((await fund(seller,p.left,409)).error.code,'ASSETS_LOCKED');
    assert.equal((await fund(buyer,p.left,409)).error.code,'LEVEL_CHANGED');
    assert.deepEqual(await fund(seller,p.first),p.receipt);
    assert.deepEqual((await meter(p.id)).upgrade_project,p.project);
    const {paidCredits,paidData}=p.project;
    cardChecks.push({id:p.id,summary:asset.name+' (внесено '+paidCredits+' кр. и '+paidData+' данных, осталось '+p.left.credits+' кр. и '+p.left.data+' данных)'});
  }
  const locked=await seller.view();
  assert.deepEqual([locked.credits,locked.storedData],[frozen.credits,frozen.storedData]);
  assert.deepEqual(await browserRun({scenario:'equipment-lot-open',origin,token:seller.token,lot:lotId,node:cardChecks}),{locked:2});
  console.log('PASS equipment lot locked: both projects visible in lot and locked in UI and API, old receipts replayed, no new seller debits; lot basis 1400');
  const bid={requestId:randomUUID(),lotId,amount:lot.min_bid};
  const offer=await request('/wave1/bids',{...bid,action:'bid-preview'},buyer.token);
  assert.ok((await request('/wave1/bids',{...bid,action:'bid',forecastToken:offer.forecastToken},buyer.token)).accepted);
  await jump(Number(lot.closes_ms)+100);
  const won=await buyer.view();
  const sold=await seller.view();
  assert.deepEqual(await one('SELECT status,leader,price::text FROM wave1_auction_lots WHERE id=$1',[lotId]),{status:'sold',leader:buyer.id,price:bid.amount});
  assert.equal(BigInt(sold.credits)-BigInt(locked.credits),BigInt(bid.amount));
  for(const p of plans) {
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
    const {cmd}=await browserRun({scenario:'equipment-finish-l3',origin,token:buyer.token,node:p.id});
    assert.deepEqual({...cmd,requestId:p.left.requestId},p.left);
    const [a,b]=await Promise.all([fund(buyer,cmd),fund(buyer,cmd)]);
    assert.deepEqual(a,b);assert.equal(a.complete,true);assert.equal(a.level,3);
    assert.deepEqual(await meter(p.id),{corporation_id:buyer.id,equipment_level:3,upgrade_project:null,basis:p.project.credits});
    const entries=(await db.query("SELECT corporation_id,count(*)::int AS n,sum(amount)::int AS total FROM economy_transactions WHERE entity_id=$1 AND type='EQUIPMENT_CONTRIBUTION' GROUP BY corporation_id",[p.id])).rows;
    assert.equal(entries.length,2);
    assert.deepEqual(entries.find(e=>e.corporation_id===buyer.id),{corporation_id:buyer.id,n:1,total:-p.left.credits});
    const initialL2=p.kind==='gpu'?600:300;
    assert.deepEqual(entries.find(e=>e.corporation_id===seller.id),{corporation_id:seller.id,n:2,total:-initialL2-p.project.paidCredits});
    console.log(`PASS equipment lot ${p.kind}: fixed ${p.project.credits}/${p.project.data}, seller ${p.first.credits}/${p.first.data}, fresh ${fresh.credits}/${fresh.data}, buyer ${cmd.credits}/${cmd.data} once, installed L3 on original node`);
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
    assert.ok(oldNode.on&&!plans.some(p=>p.id===bill.entity_id));
    assert.equal(bill.amount,-{storage:4,gpu:12,support:4}[oldNode.kind]);
  }
  const upkeep=bills.reduce((sum,b)=>sum-b.amount,0);
  const {produced}=await one(`SELECT coalesce(sum(amount),0)::int AS produced FROM wave1_training_events
    WHERE corporation_id=$1 AND kind='PRODUCTION' AND game_ms>$2 AND game_ms<=$3`,interval);
  assert.equal(spent,1901n+BigInt(upkeep));assert.equal(used,91-produced);
  for(const p of plans) {
    const q=done.recovery.nodes.find(n=>n.id===p.id).upgrade;
    assert.deepEqual([q.current.level,q.current.capacity,q.current.upkeep,q.next.level],p.kind==='gpu'?[3,270,18,4]:[3,12,6,4]);
  }
  console.log(`PASS equipment lot completion: bid ${bid.amount}; two browser completions, 1901 credits and 91 data in installments; separate upkeep ${upkeep} (${bills.map(b=>-b.amount).join('+')}), production ${produced}; net cash -${spent}, net stock -${used}; one buyer posting per node`);
}
