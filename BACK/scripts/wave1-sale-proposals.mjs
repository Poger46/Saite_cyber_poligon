import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { withdraw } from '../src/storage-lots.mjs';

export async function checkSaleProposals({db,request,company,invite,origin,browserRun}) {
  const suffix=randomUUID().slice(0,8);
  const buyerName='Покупатель '+suffix;
  const seller=await company('Продавец '+suffix), buyer=await company(buyerName);
  const owner=await invite(seller,'seller_'+suffix,'OWNER');
  const member=await invite(seller,'member_'+suffix,'MEMBER');
  const recipient=await invite(buyer,'buyer_'+suffix,'OWNER');
  const view=async token=>(await request('/me',null,token)).wave;
  const command=(token,payload,status=200)=>request('/wave1/sales',payload,token,status);
  const initial=await view(owner);
  const node=initial.recovery.nodes.find(n=>n.primary).id;
  const gateway=(await db.query('SELECT gateway_id FROM wave1_companies WHERE corporation_id=$1',[seller.id])).rows[0].gateway_id;
  await withdraw(db,seller.id,initial.storedData-7);
  await db.query('UPDATE wave1_companies SET stored_data=7 WHERE corporation_id=$1',[seller.id]);
  await db.query('UPDATE wave1_meter SET bought_basis=1001,acquired_ms=0 WHERE node_id=$1',[node]);
  const snapshot=async()=>(await db.query(`SELECT w.corporation_id,c.credits,w.stored_data,w.external_data,w.reserved_credits,
    w.storage_id,w.gateway_id,(SELECT corporation_id FROM nodes WHERE id=$3) AS node_owner,
    (SELECT count(*) FROM economy_transactions WHERE corporation_id=c.id) AS ledger_rows
    FROM wave1_companies w JOIN corporations c ON c.id=w.corporation_id
    WHERE c.id IN ($1,$2) ORDER BY c.id`,[seller.id,buyer.id,node])).rows;
  const before=await snapshot();
  const quote=(await view(owner)).sales.nodes.find(n=>n.node===node);
  assert.equal(quote.price,'600');assert.equal(quote.units,7);
  const base={action:'create',companyId:seller.id,node,buyerName,price:'600',units:7};
  const create=(extra={})=>({...base,requestId:randomUUID(),...extra});
  const revoke=id=>({action:'withdraw',companyId:seller.id,proposalId:id});
  assert.equal((await command(member,create(),403)).error.code,'ROLE_REQUIRED');
  assert.equal((await command(owner,create({node:gateway}),409)).error.code,'NODE_UNAVAILABLE');
  assert.equal((await command(owner,create({units:6}),409)).error.code,'SALE_QUOTE_CHANGED');
  const cmds=[create(),create()];
  const race=await Promise.all(cmds.map(cmd=>command(owner,cmd,[200,409])));
  const winner=race.findIndex(r=>r.status==='OPEN');assert.notEqual(winner,-1);
  assert.equal(race[1-winner].error.code,'SALE_ALREADY_OPEN');
  const first=race[winner];
  assert.deepEqual(await command(owner,cmds[winner]),first);
  const incoming=(await view(recipient)).sales.offers.filter(o=>o.id===first.id);
  assert.equal(incoming.length,1);assert.equal(incoming[0].price,'600');assert.equal(incoming[0].stored_units,7);
  assert.equal((await command(recipient,{...revoke(first.id),companyId:buyer.id},404)).error.code,'SALE_NOT_FOUND');
  assert.equal((await command(owner,revoke(first.id))).status,'WITHDRAWN');
  assert.equal((await command(owner,revoke(first.id))).status,'WITHDRAWN');
  assert.equal((await command(owner,cmds[winner])).status,'WITHDRAWN');
  assert.deepEqual(await snapshot(),before);
  console.log('PASS sale proposal race: one OPEN, competing request rejected, original request replayed; seller and buyer balances, stock, owner and ledger unchanged after withdrawal');
  const ui={origin,token:owner};
  const shown=await browserRun({...ui,scenario:'sale-create',node,attempt:{buyer:buyerName}});
  assert.equal(shown.price,'600');assert.equal(shown.units,7);
  assert.equal((await browserRun({...ui,scenario:'sale-withdraw',node:shown.id})).status,'WITHDRAWN');
  assert.deepEqual(await snapshot(),before);
  console.log('PASS sale proposal UI: seller confirmed 600 credits and 7 units, saw and withdrew offer, both companies retained their balances and gateways');
  const buyerNode=(await view(recipient)).recovery.nodes.find(n=>n.primary).id;
  await db.query('UPDATE wave1_meter SET bought_basis=1000,acquired_ms=0 WHERE node_id=$1',[buyerNode]);
  const reverse={action:'create',companyId:buyer.id,node:buyerNode,buyerName:seller.name,price:'600',units:(await view(recipient)).storedData};
  const preceding=await command(recipient,{...reverse,requestId:randomUUID()});
  const caseId=randomUUID();
  await db.query("UPDATE wave1_companies SET online=false,debt=10,auction_case=$2,auction_state='awaiting',auction_due=NULL WHERE corporation_id=$1",[buyer.id,caseId]);
  await db.query("UPDATE wave1_meter SET running_since=NULL,cycle_ms=NULL WHERE corporation_id=$1",[buyer.id]);
  await request('/wave1/recovery',{action:'publish',caseId,requestId:randomUUID()},recipient);
  assert.equal((await db.query('SELECT status FROM wave1_sale_proposals WHERE id=$1',[preceding.id])).rows[0].status,'WITHDRAWN');
  assert.equal((await command(recipient,{...reverse,requestId:randomUUID()},409)).error.code,'ASSETS_LOCKED');
  console.log('PASS sale proposal auction: publishing the bankruptcy lot withdrew its offer and blocked a new proposal on the same node');
  const last=await command(owner,create());
  const session=(await db.query('SELECT id,status FROM game_sessions ORDER BY created_at DESC LIMIT 1')).rows[0];
  await db.query("UPDATE game_sessions SET status='PAUSED' WHERE id=$1",[session.id]);
  const advance=()=>db.query("UPDATE wave1_clock SET epoch=epoch-interval '25 hours'");
  await advance();
  assert.ok((await view(recipient)).sales.offers.some(o=>o.id===last.id));
  await db.query("UPDATE game_sessions SET status='RUNNING' WHERE id=$1",[session.id]);
  assert.ok((await view(recipient)).sales.offers.some(o=>o.id===last.id));
  await advance();
  assert.ok(!(await view(recipient)).sales.offers.some(o=>o.id===last.id));
  const final=(await db.query('SELECT status,expires_ms-created_ms AS duration FROM wave1_sale_proposals WHERE id=$1',[last.id])).rows[0];
  assert.equal(final.status,'EXPIRED');assert.equal(Number(final.duration),24*3600000);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM wave1_sale_receipts WHERE buyer_corporation_id=$1',[buyer.id])).rows[0].n,0);
  console.log('PASS sale proposal expiry: 24 game hours, offer persisted through 25 hours paused, expired after resumed game time; no settlement receipts');
}
