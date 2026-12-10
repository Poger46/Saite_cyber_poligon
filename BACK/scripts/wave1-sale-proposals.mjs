import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { withdraw,depositCorporate } from '../src/storage-lots.mjs';

async function checkAcceptance({db,request,company,invite,origin,browserRun}) {
  const suffix=randomUUID().slice(0,8),seller=await company('Склад '+suffix),buyer=await company('Приёмка '+suffix);
  const owner=await invite(seller,'stock_'+suffix,'OWNER'),recipient=await invite(buyer,'take_'+suffix,'OWNER');
  const view=async token=>(await request('/me',null,token)).wave;
  const sale=(token,cmd,status=200)=>request('/wave1/sales',cmd,token,status);
  const initial=await view(owner),full=await view(recipient),node=randomUUID();
  await withdraw(db,seller.id,initial.storedData);
  await db.query('UPDATE wave1_companies SET stored_data=0 WHERE corporation_id=$1',[seller.id]);
  await depositCorporate(db,buyer.id,100-full.storedData,0,'OPENING');
  await db.query('UPDATE wave1_companies SET stored_data=100 WHERE corporation_id=$1',[buyer.id]);
  await db.query(`INSERT INTO nodes(id,corporation_id,owner_type,name,server_type,difficulty,parent_node_id,is_gateway,visibility)
    SELECT $2,$1,'PLAYER','Склад AT-63','INFORMATION',1,gateway_id,false,'BEHIND_GATEWAY' FROM wave1_companies WHERE corporation_id=$1`,[seller.id,node]);
  await db.query(`INSERT INTO wave1_meter(node_id,corporation_id,kind,due_ms,running_since,acquired_ms,bought_basis,units)
    SELECT $2,$1,'storage',next_bill,next_bill-3600000,0,1001,7 FROM wave1_companies WHERE corporation_id=$1`,[seller.id,node]);
  const offer=await sale(owner,{action:'create',companyId:seller.id,node,buyerName:buyer.name,requestId:randomUUID(),price:'600',units:7});
  const base={companyId:buyer.id,proposalId:offer.id}, quote=()=>sale(recipient,{...base,action:'preview'});
  const old=await quote();assert.equal(old.units,7);
  await request('/wave1/recovery',{action:'unload',node,amount:6,requestId:randomUUID()},owner);
  // An unpaid ten-credit invoice on this node is now due. Let the normal settlement post it.
  await db.query('UPDATE corporations SET credits=0 WHERE id=$1',[seller.id]);
  await db.query("UPDATE wave1_meter SET running_since=NULL,accrued=36000000,due_ms=next_bill-3600000 FROM wave1_companies w WHERE node_id=$1 AND w.corporation_id=wave1_meter.corporation_id",[node]);
  const before=await view(owner);assert.equal(before.debt,10);assert.equal(before.storedData,6);
  const credits=async id=>BigInt((await db.query('SELECT credits FROM corporations WHERE id=$1',[id])).rows[0].credits);
  const who=async()=>(await db.query('SELECT corporation_id FROM nodes WHERE id=$1',[node])).rows[0].corporation_id;
  const funds=await credits(buyer.id);
  const reject=await sale(recipient,{...base,action:'accept',requestId:randomUUID(),price:old.price,units:old.units,debt:old.debt},409);
  assert.equal(reject.error.code,'SALE_QUOTE_CHANGED');assert.equal(reject.preview.units,1);assert.equal(reject.preview.debt,'10');
  assert.equal(await who(),seller.id);assert.equal(await credits(buyer.id),funds);assert.equal(await credits(seller.id),0n);
  const {cmd,receipt}=await browserRun({origin,token:recipient,scenario:'sale-accept',node:offer.id});
  assert.equal(receipt.units,1);assert.equal(receipt.price,'600');assert.equal(receipt.debt,'10');
  assert.equal(receipt.debtDue-receipt.at,3600000);
  const retries=await Promise.all([sale(recipient,cmd),sale(recipient,cmd)]);
  for(const copy of retries) assert.deepEqual(copy,receipt);
  assert.equal(await who(),buyer.id);assert.equal(await credits(buyer.id),funds-600n);assert.equal(await credits(seller.id),600n);
  assert.equal((await view(owner)).debt,0);assert.equal((await view(owner)).storedData,6);assert.equal((await view(recipient)).storedData,100);
  const meter=(await db.query('SELECT corporation_id,units,bought_basis FROM wave1_meter WHERE node_id=$1',[node])).rows[0];
  assert.equal(meter.corporation_id,buyer.id);assert.equal(meter.units,1);assert.equal(Number(meter.bought_basis),600);
  const counts=(await db.query(`SELECT (SELECT count(*)::int FROM wave1_sale_receipts WHERE proposal_id=$1) AS receipts,
    (SELECT count(*)::int FROM wave1_sale_debts WHERE proposal=$1 AND status='pending' AND amount=10) AS debts,
    (SELECT count(*)::int FROM economy_transactions WHERE entity_id=$1 AND type IN ('SALE_PURCHASE','SALE_PROCEEDS')) AS entries`,[offer.id])).rows[0];
  assert.deepEqual(counts,{receipts:1,debts:1,entries:2});
  await db.query("UPDATE wave1_clock SET epoch=epoch-interval '1 hour'");
  await view(recipient);await view(recipient);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM economy_transactions WHERE entity_id=$1 AND type='SALE_DEBT_PAYMENT' AND amount=-10",[offer.id])).rows[0].n,1);
  assert.deepEqual(await sale(recipient,cmd),receipt);
  console.log('PASS AT-63 acceptance: 7 offered, 6 unloaded via API, stale quote rejected; browser confirmed 1 unit and 10 debt for 600 credits, buyer primary remained 100/100, seller retained 6; concurrent retries and retry after payment returned one receipt, one transfer, one payment at +1h');
  // The six retained units are now on the seller's last warehouse.
  const last=(await view(owner)).recovery.nodes.find(n=>n.primary).id;
  // Give the last node a recorded purchase basis so its actual sale finances the replacement.
  await db.query('UPDATE wave1_meter SET bought_basis=1001,acquired_ms=0 WHERE node_id=$1',[last]);
  const gateway=async()=>(await db.query('SELECT gateway_id,external_data FROM wave1_companies WHERE corporation_id=$1',[seller.id])).rows[0];
  const gateBefore=await gateway();
  const lastQuote=(await view(owner)).sales.nodes.find(n=>n.node===last);
  assert.equal(lastQuote.units,6);
  const lastOffer=await sale(owner,{action:'create',companyId:seller.id,node:last,buyerName:buyer.name,
    price:lastQuote.price,units:lastQuote.units,requestId:randomUUID()});
  const lastBase={companyId:buyer.id,proposalId:lastOffer.id};
  const updated=await sale(recipient,{...lastBase,action:'preview'});
  const acceptLast={...lastBase,action:'accept',requestId:randomUUID(),price:updated.price,units:updated.units,debt:updated.debt};
  const [a,b]=await Promise.all([sale(recipient,acceptLast),sale(recipient,acceptLast)]);
  assert.deepEqual(a,b);assert.equal(a.units,6);
  assert.deepEqual(await gateway(),gateBefore);
  const source=(await db.query('SELECT storage_id,stored_data,online FROM wave1_companies WHERE corporation_id=$1',[seller.id])).rows[0];
  assert.deepEqual(source,{storage_id:null,stored_data:0,online:false});
  const target=(await db.query('SELECT corporation_id,units FROM wave1_meter WHERE node_id=$1',[last])).rows[0];
  assert.deepEqual(target,{corporation_id:buyer.id,units:6});
  console.log('PASS AT-63 last warehouse: two simultaneous first confirmations returned identical receipts; 6 retained units delivered on the node, seller primary removed, gateway and buffer preserved');
  const replace=(cmd,status=200)=>request('/wave1/replacement-storage',cmd,owner,status);
  const empty=await view(owner);
  assert.equal(empty.recovery.replacement.sale,lastOffer.id);
  const gpu=empty.recovery.nodes.find(n=>n.kind==='gpu');
  const basePurchase={companyId:seller.id,sale:lastOffer.id,requestId:randomUUID()};
  const off=await replace({...basePurchase,action:'preview'});
  assert.equal(off.preview.online,false);
  await request('/wave1/recovery',{action:'start',node:gpu.id,requestId:randomUUID()},owner);
  const updatedPrice=await replace({...basePurchase,action:'confirm',quote:off.quote});
  assert.equal(updatedPrice.preview.online,true);
  const fundsBefore=await credits(seller.id), gateAtPurchase=await gateway();
  const purchase=await browserRun({origin,token:owner,scenario:'replacement-storage',node:lastOffer.id});
  const r=purchase.receipt;
  assert.equal(r.price,800);assert.equal(r.workPay,0);assert.equal(r.data,0);assert.equal(r.capacity,100);
  assert.equal(r.units,0);assert.equal(r.online,true);assert.notEqual(r.node,last);
  assert.equal(r.firstCycle,r.at+3600000);assert.equal(r.firstBill,r.firstCycle);
  const state=async()=>(await db.query(`SELECT w.storage_id,w.stored_data,w.gateway_id,w.external_data,
    n.parent_node_id,m.equipment_level,m.due_ms,w.next_storage,w.mode FROM wave1_companies w
    JOIN nodes n ON n.id=w.storage_id JOIN wave1_meter m ON m.node_id=n.id WHERE w.corporation_id=$1`,[seller.id])).rows[0];
  const start=await state();
  assert.equal(start.storage_id,r.node);assert.equal(start.parent_node_id,gateAtPurchase.gateway_id);
  assert.equal(start.mode,'accumulate');assert.equal(start.equipment_level,1);assert.equal(start.stored_data,0);
  assert.equal(Number(start.due_ms),r.firstBill);assert.equal(Number(start.next_storage),r.firstCycle);
  assert.deepEqual(await gateway(),gateAtPurchase);assert.equal(await credits(seller.id),fundsBefore-800n);
  assert.deepEqual(await replace(purchase.cmd),r);
  assert.equal((await replace({...purchase.cmd,requestId:randomUUID()},409)).error.code,'REPLACEMENT_UNAVAILABLE');
  assert.equal((await db.query("SELECT count(*)::int AS n FROM wave1_meter WHERE corporation_id=$1 AND kind='storage'",[seller.id])).rows[0].n,1);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM economy_transactions WHERE entity_id=$1 AND type='SERVER_PURCHASE' AND amount=-800",[r.node])).rows[0].n,1);
  // Move close to the verified boundary, leaving room for real HTTP/browser latency.
  await db.query("UPDATE wave1_clock SET epoch=clock_timestamp()-($1::bigint*interval '1 millisecond')",[r.firstCycle-60000]);
  assert.equal((await view(owner)).storedData,0);
  const bills=async()=>(await db.query("SELECT amount,idempotency_key FROM economy_transactions WHERE entity_id=$1 AND type='NODE_UPKEEP'",[r.node])).rows;
  assert.equal((await bills()).length,0);
  await db.query("UPDATE wave1_clock SET epoch=clock_timestamp()-($1::bigint*interval '1 millisecond')",[r.firstCycle]);
  const produced=await view(owner);assert.equal(produced.storedData,5);assert.equal(produced.online,true);
  assert.equal(produced.recovery.storageUpgrade.current.capacity,100);assert.equal(produced.debt,0);
  assert.deepEqual(await replace(purchase.cmd),r);
  const events=(await db.query("SELECT amount,game_ms FROM wave1_training_events WHERE corporation_id=$1 AND kind='PRODUCTION' AND game_ms>=$2",[seller.id,r.at])).rows;
  assert.equal(events.length,1);assert.equal(Number(events[0].game_ms),r.firstCycle);assert.equal(events[0].amount,5);
  const invoices=await bills();assert.equal(invoices.length,1);assert.equal(Number(invoices[0].amount),-4);
  assert.ok(invoices[0].idempotency_key.endsWith(':'+r.firstBill));
  assert.deepEqual((await db.query('SELECT corporation_id,units FROM wave1_meter WHERE node_id=$1',[last])).rows[0],target);
  console.log('PASS AT-63 replacement: browser purchase 800 credits, 0 data; two simultaneous confirmations and retries returned one receipt, one node and one debit; primary L1 0/100, unchanged gateway and buffer, sold stock 6 retained by buyer; at +59 min 0 units and 0 invoices, at +60 min 5 units and one invoice of 4');
}

export async function checkSaleProposals({db,request,company,invite,origin,browserRun}) {
  await checkAcceptance({db,request,company,invite,origin,browserRun});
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
