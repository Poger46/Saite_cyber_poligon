import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';

export async function checkFundedDefault({db,one,jump,fund,payment,meter,request,origin,browserRun,participant,seller,buyer,projects,lot,original}) {
  const hour=3600000;
  assert.match((await one('SELECT current_database() AS name')).name,/^qa_recovery_[0-9a-f]{12}$/);
  const deal=id=>one('SELECT * FROM wave1_auction_lots WHERE id=$1',[id]);
  const acquired=await deal(lot.id);
  const due=Number(acquired.debt_due);
  assert.deepEqual([acquired.leader,acquired.assumed_debt,acquired.debt_status,due-Number(acquired.transferred_ms)],
    [buyer.id,'22','pending',hour]);

  await jump(due-120000);
  const current=await buyer.view();
  assert.ok(current.online&&current.debt===0);
  assert.equal(current.reservedCredits,'0');
  // Set only the test treasury. Leave 21 after both contributions and the buyer's own earlier bills.
  const upkeep=current.recovery.nodes.filter(n=>n.on&&n.due<due)
    .reduce((sum,n)=>sum+({gpu:12,storage:4,support:4}[n.kind]),0);
  await db.query('UPDATE corporations SET credits=$2 WHERE id=$1',[buyer.id,321+upkeep]);
  const before=await buyer.view();
  const carried=[];
  for(const p of projects) {
    const credits=p.kind==='gpu'?200:100,data=p.kind==='gpu'?10:5;
    assert.deepEqual((await meter(p.id)).upgrade_project,p.project);
    const cmd=payment(p.id,p.project,credits,data);
    const receipt=await fund(buyer,cmd);
    assert.deepEqual(await fund(buyer,cmd),receipt);
    const project={...p.project,paidCredits:p.project.paidCredits+credits,paidData:p.project.paidData+data};
    assert.deepEqual([receipt.complete,receipt.level,receipt.paidCredits,receipt.paidData],[false,2,project.paidCredits,project.paidData]);
    carried.push({...p,project,cmd,receipt,left:payment(p.id,project,project.credits-project.paidCredits,project.data-project.paidData)});
  }
  const partial=await buyer.view();
  assert.deepEqual([partial.storedData,partial.debt,partial.online],[before.storedData-15,0,true]);
  assert.equal((await deal(lot.id)).debt_status,'pending');
  await jump(due+100);
  const failed=await buyer.view(),again=await buyer.view();
  assert.ok(failed.auction.caseId&&again.auction.caseId===failed.auction.caseId);
  assert.deepEqual([failed.auction.state,failed.online,failed.debt,again.debt],['awaiting',false,22,22]);
  assert.ok(failed.recovery.nodes.every(n=>!n.on));
  assert.equal((await deal(lot.id)).debt_status,'overdue');
  const overdue=await one(`SELECT count(*)::int AS n,min(balance_after)::int AS cash,min(amount)::int AS amount,
    min((details->>'gameMs')::bigint)::text AS at FROM economy_transactions WHERE entity_id=$1 AND type='LOT_DEBT_OVERDUE'`,[lot.id]);
  assert.deepEqual(overdue,{n:1,cash:21,amount:0,at:String(due)});
  console.log('PASS funded default deadline: buyer contributed GPU 200/10 and support 100/5, exactly +1h an unpaid 22 with 21 free created one case; all nodes stopped');

  const next=await participant();
  const command={action:'publish',caseId:failed.auction.caseId,requestId:randomUUID()};
  const {lotId}=await request('/wave1/recovery',command,buyer.token);
  const resale=await deal(lotId);
  assert.deepEqual([resale.status,resale.debt_at_open,resale.corporation_id],['open','22',buyer.id]);
  assert.ok(Number(resale.assumed_debt)>=22);
  const card=[];
  for(const p of carried) {
    const asset=resale.assets.find(a=>a.id===p.id);
    assert.deepEqual([asset.level,asset.project],[2,p.project]);
    assert.equal((await fund(buyer,p.left,409)).error.code,'ASSETS_LOCKED');
    assert.deepEqual(await fund(buyer,p.cmd),p.receipt);
    card.push({id:p.id,summary:asset.name+' (внесено '+p.project.paidCredits+' кр. и '+p.project.paidData+' данных, осталось '+p.left.credits+' кр. и '+p.left.data+' данных)'});
  }
  assert.deepEqual(await browserRun({scenario:'equipment-lot-open',origin,token:buyer.token,lot:lotId,node:card}),{locked:2});
  const bid={requestId:randomUUID(),lotId,amount:resale.min_bid};
  const quote=await request('/wave1/bids',{...bid,action:'bid-preview'},next.token);
  assert.ok((await request('/wave1/bids',{...bid,action:'bid',forecastToken:quote.forecastToken},next.token)).accepted);
  await jump(Number(resale.closes_ms)+60000);
  const won=await next.view();
  const sale=await deal(lotId);
  assert.deepEqual([sale.status,sale.leader,sale.price,sale.debt_status],['sold',next.id,bid.amount,'pending']);
  assert.equal((await deal(lot.id)).debt_status,'transferred');
  assert.equal((await buyer.view()).debt,0);
  for(const p of carried) {
    const expected=p.kind==='gpu'?[860,48,1007,46]:[430,22,504,25];
    assert.deepEqual([p.project.paidCredits,p.project.paidData,p.left.credits,p.left.data],expected);
    const inherited=won.recovery.nodes.find(n=>n.id===p.id);
    assert.deepEqual([inherited.upgrade.credits,inherited.upgrade.data,inherited.upgrade.paidCredits,inherited.upgrade.paidData],
      [p.project.credits,p.project.data,expected[0],expected[1]]);
    assert.deepEqual(await meter(p.id),{corporation_id:next.id,equipment_level:2,upgrade_project:p.project,basis:0});
    for(const previous of [seller,buyer]) assert.equal((await fund(previous,p.left,409)).error.code,'LEVEL_CHANGED');
    const {cmd}=await browserRun({scenario:'equipment-finish-l3',origin,token:next.token,node:p.id});
    assert.deepEqual({...cmd,requestId:p.left.requestId},p.left);
    const [a,b]=await Promise.all([fund(next,cmd),fund(next,cmd)]);
    assert.deepEqual(a,b);assert.equal(a.level,3);assert.ok(a.complete);
    assert.deepEqual(await meter(p.id),{corporation_id:next.id,equipment_level:3,upgrade_project:null,basis:p.project.credits});
    const entries=(await db.query("SELECT corporation_id,count(*)::int AS n,sum(amount)::int AS amount FROM economy_transactions WHERE entity_id=$1 AND type='EQUIPMENT_CONTRIBUTION' GROUP BY corporation_id",[p.id])).rows;
    assert.equal(entries.length,3);
    for(const [id,n,amount] of [[seller.id,3,p.first.credits+p.second.credits+(p.kind==='gpu'?600:300)],
      [buyer.id,1,p.cmd.credits],[next.id,1,p.left.credits]]) assert.deepEqual(entries.find(e=>e.corporation_id===id),{corporation_id:id,n,amount:-amount});
    console.log(`PASS funded default ${p.kind}: fixed ${p.project.credits}/${p.project.data}, carried ${expected[0]}/${expected[1]}, final buyer paid ${cmd.credits}/${cmd.data} once -> L3`);
  }
  const done=await next.view();
  assert.equal(BigInt(won.credits)-BigInt(done.credits),1511n);
  assert.equal(won.storedData-done.storedData,71);
  await jump(Number(sale.debt_due)+100);
  await next.view();await next.view();
  assert.equal((await deal(lotId)).debt_status,'paid');
  assert.equal((await deal(lot.id)).debt_status,'transferred');
  assert.equal((await deal(original.id)).status,'unsold');
  const paymentRows=await one("SELECT count(*)::int AS n,sum(amount)::int AS amount FROM economy_transactions WHERE entity_id=ANY($1::uuid[]) AND type='LOT_DEBT_PAYMENT'",[[lot.id,lotId]]);
  assert.deepEqual(paymentRows,{n:1,amount:-Number(resale.assumed_debt)});
  console.log(`PASS funded default completion: first sale ${acquired.price}, inherited 22 overdue and transferred; resale ${sale.price}, new assumed debt ${resale.assumed_debt} paid once; final installments 1511/71`);
}
