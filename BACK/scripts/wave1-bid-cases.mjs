import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {withdraw,depositCorporate} from '../src/storage-lots.mjs';

export async function checkBids({db,request,company,invite}) {
  const H=3600000;
  const one=async(s,args=[])=>(await db.query(s,args)).rows[0];
  const jump=ms=>db.query("UPDATE wave1_clock SET epoch=clock_timestamp()-$1::bigint*interval '1 millisecond'",[ms]);
  async function setup() {
    const org=await company('AU '+randomUUID());
    const token=await invite(org,'a'+randomUUID().replaceAll('-','').slice(0,20),'OWNER');
    const me=async()=>(await request('/me',null,token)).wave;
    await me();return {id:org.id,token,me};
  }
  async function offer(who,lot,amount,status=200,key=randomUUID(),action='bid') {
    return request('/wave1/bids',{action,requestId:key,lotId:lot,amount:String(amount)},who.token,status);
  }
  const action=(who,cmd,body={},status=200)=>request('/wave1/recovery',{action:cmd,requestId:randomUUID(),...body},who.token,status);
  async function sell(org,quantity) {
    await request('/wave1/support',{requestId:randomUUID()},org.token);
    const stock=await org.me();
    await withdraw(db,org.id,stock.storedData-quantity);
    await db.query('UPDATE wave1_companies SET stored_data=$2,debt=10,online=false WHERE corporation_id=$1',[org.id,quantity]);
    await db.query('UPDATE wave1_meter SET running_since=NULL,accrued=0 WHERE corporation_id=$1',[org.id]);
    const placed=await action(org,'publish',{caseId:(await org.me()).auction.caseId});
    return one('SELECT * FROM wave1_auction_lots WHERE id=$1',[placed.lotId]);
  }
  const seller=await setup(),seller2=await setup(),a=await setup(),b=await setup(),c=await setup();
  const reserve=async org=>BigInt((await one('SELECT reserved_credits FROM wave1_companies WHERE corporation_id=$1',[org.id])).reserved_credits);
  const cash=async org=>BigInt((await one('SELECT credits FROM corporations WHERE id=$1',[org.id])).credits);
  // Isolate investment cash flows from ordinary operating income and upkeep.
  for(const buyer of [a,b,c]) {
    await db.query('UPDATE wave1_meter SET running_since=NULL,accrued=0 WHERE corporation_id=$1',[buyer.id]);
    await db.query('UPDATE wave1_companies SET online=false WHERE corporation_id=$1',[buyer.id]);
  }
  await db.query('UPDATE corporations SET credits=250 WHERE id=$1',[a.id]);
  const bStock=(await b.me()).storedData;
  await depositCorporate(db,b.id,100-bStock,0,'QA_OPENING');
  await db.query('UPDATE wave1_companies SET stored_data=100 WHERE corporation_id=$1',[b.id]);
  const l=await sell(seller,7);
  await jump(Number(l.opened_ms)+2*H);
  const other=await sell(seller2,4);
  await offer(seller,l.id,100,409);
  await offer(a,other.id,100);
  await offer(a,l.id,100);
  assert.equal(await reserve(a),200n);
  const receiptKey=randomUUID(),receipt=await offer(b,l.id,110,200,receiptKey);
  assert.deepEqual(await offer(b,l.id,110,200,receiptKey),receipt);
  assert.equal(await reserve(a),100n);assert.equal(await cash(a),250n);
  assert.equal(await reserve(b),110n);
  await offer(b,l.id,115);assert.equal(await reserve(b),115n);
  const race=await Promise.all([offer(c,l.id,120,[200,409]),offer(b,l.id,120,[200,409])]);
  assert.equal(race.filter(x=>x.error?.code==='BID_RANGE').length,1);
  assert.equal((await one("SELECT count(*)::int AS n FROM wave1_bids WHERE lot=$1 AND amount=120",[l.id])).n,1);
  const projection=await offer(b,l.id,160,200,randomUUID(),'bid-preview');
  assert.equal(projection.free,String(await cash(b)-160n));
  assert.equal(projection.forecast.at(-1).balance,String(await cash(b)-170n));
  await offer(b,l.id,160);
  assert.equal(await reserve(b),160n);assert.equal(await reserve(c),0n);
  await offer(a,l.id,161,409);assert.equal(await reserve(a),100n);
  console.log('PASS AU outbid and concurrent bids: 200 -> 100 on remaining lot; 110 -> 115; one equal bid accepted; final 160');
  const buyerCash=await cash(b),sellerCash=await cash(seller);
  await jump(Number(l.closes_ms)+20);
  await Promise.all([b.me(),seller.me(),a.me()]);
  const deal=await one('SELECT * FROM wave1_auction_lots WHERE id=$1',[l.id]);
  assert.deepEqual([deal.status,deal.leader,deal.price,deal.debt_status,Number(deal.debt_due)-Number(deal.transferred_ms)],['sold',b.id,'160','pending',H]);
  assert.equal(await reserve(b),0n);assert.equal(await reserve(a),100n);
  assert.equal(await cash(b),buyerCash-160n);assert.equal(await cash(seller),sellerCash+160n);
  const pending=await offer(b,other.id,101,200,randomUUID(),'bid-preview');
  assert.deepEqual(pending.forecast.flatMap(p=>p.debts.map(d=>[d.id,d.source,d.status])),[
    [l.id,'won','paid'],[other.id,'proposed','paid']]);
  assert.equal(pending.forecast.find(p=>p.debts.some(d=>d.id===l.id)).at,Number(deal.debt_due));
  assert.equal(await reserve(b),0n);
  await offer(c,l.id,161,409);
  const assets=await db.query(`SELECT n.id,n.corporation_id,n.parent_node_id,m.units,m.running_since,m.accrued
    FROM nodes n JOIN wave1_meter m ON n.id=m.node_id WHERE n.id=ANY($1)`,[l.assets.map(n=>n.id)]);
  const buyerGateway=(await one('SELECT gateway_id FROM wave1_companies WHERE corporation_id=$1',[b.id])).gateway_id;
  assert.equal(assets.rowCount,3);
  assert.ok(assets.rows.every(n=>n.corporation_id===b.id&&n.parent_node_id===buyerGateway&&n.running_since===null&&n.accrued==='0'));
  const inherited=l.assets.find(n=>n.kind==='storage').id;
  assert.equal(assets.rows.find(n=>n.id===inherited).units,7);
  assert.deepEqual(await one('SELECT debt,stored_data,storage_id,gpu_id FROM wave1_companies WHERE corporation_id=$1',[seller.id]),
    {debt:0,stored_data:0,storage_id:null,gpu_id:null});
  assert.equal((await b.me()).storedData,100);
  await jump(Number(deal.debt_due)-1000);await b.me();assert.equal(await cash(b),buyerCash-160n);
  await jump(Number(deal.debt_due)+10);await Promise.all([b.me(),b.me()]);assert.equal(await cash(b),buyerCash-170n);
  assert.equal((await one('SELECT debt_status FROM wave1_auction_lots WHERE id=$1',[l.id])).debt_status,'paid');
  const counts=await db.query("SELECT type,count(*)::int AS n FROM economy_transactions WHERE entity_id=$1 GROUP BY type ORDER BY type",[l.id]);
  assert.deepEqual(counts.rows.map(x=>[x.type,x.n]),[['LOT_DEBT_PAYMENT',1],['LOT_PROCEEDS',1],['LOT_PURCHASE',1]]);
  await action(b,'start',{node:l.assets.find(n=>n.kind==='gpu').id});
  await action(b,'start',{node:inherited});
  assert.ok((await b.me()).recovery.nodes.find(n=>n.id===inherited).on);
  const primary=(await one('SELECT storage_id FROM wave1_companies WHERE corporation_id=$1',[b.id])).storage_id;
  await action(b,'start',{node:primary});
  await action(b,'unload',{node:inherited,amount:7},409);
  assert.equal((await one('SELECT units FROM wave1_meter WHERE node_id=$1',[inherited])).units,7);
  await request('/wave1/support',{requestId:randomUUID()},b.token);
  const movedKey=randomUUID(),beforeMove=(await b.me()).storedData;
  await action(b,'unload',{node:inherited,amount:7,requestId:movedKey});
  await action(b,'unload',{node:inherited,amount:7,requestId:movedKey});
  assert.equal((await b.me()).storedData,beforeMove+7);
  assert.equal((await one('SELECT units FROM wave1_meter WHERE node_id=$1',[inherited])).units,0);
  await action(seller,'kit',{node:l.id});assert.ok((await seller.me()).online);
  await action(seller,'kit',{node:l.id},409);
  await offer(a,other.id,249);await jump(Number(other.closes_ms)+20);await a.me();
  assert.equal(await cash(a),1n);
  await jump(Number(other.closes_ms)+H+20);const insolvent=await a.me();
  assert.equal(insolvent.online,false);assert.equal(insolvent.debt,10);assert.ok(insolvent.auction.caseId);
  assert.equal((await one('SELECT debt_status FROM wave1_auction_lots WHERE id=$1',[other.id])).debt_status,'overdue');
  console.log('PASS AU sale and inherited debt: 3 server IDs, 7 data with full buyer warehouse, 160 to seller, 10 due at +1h once; overdue buyer retains debt');
}
