import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {depositCorporate} from '../src/storage-lots.mjs';

export async function checkRecovery({db,request,company,invite,dropBidBeforeDelivery}) {
  const H=3600000, M=60000;
  const org=await company('Recovery '+randomUUID());
  const id=org.id;
  let credentials;
  let owner=await invite(org,'r'+randomUUID().replaceAll('-','').slice(0,20),'OWNER',false,c=>{credentials=c;});
  const me=async()=>(await request('/me',null,owner)).wave;
  const recover=(action,args={},status=200)=>request('/wave1/recovery',{action,requestId:randomUUID(),...args},owner,status);
  const one=async(sql,args=[])=>(await db.query(sql,args)).rows[0];
  const clock=async()=>Number((await one('SELECT floor(extract(epoch FROM(clock_timestamp()-epoch))*1000) AS ms FROM wave1_clock')).ms);
  const jump=ms=>db.query("UPDATE wave1_clock SET epoch=clock_timestamp()-$1::bigint*interval '1 millisecond'",[ms]);
  await me();
  const ids=await one('SELECT gpu_id AS gpu, storage_id AS storage FROM wave1_companies WHERE corporation_id=$1',[id]);
  async function fixture({cash=0,debt=0,stock=0,external=0,online=false,mode='auto',reserve=0}={}) {
    // All fixtures advance the clone clock; receipt keys and ledger periods stay unique.
    const at=await clock()+2*H;
    await jump(at);
    await db.query('UPDATE corporations SET credits=$2 WHERE id=$1',[id,cash]);
    await db.query(`UPDATE wave1_companies SET stored_data=$2,debt=$3,external_data=$4,online=$5,mode=$6,
      auto_sell=$2>=60,next_bill=$7,next_storage=$7,recovery_pending=NOT $5,protection_until=NULL,reserved_credits=$8,
      storage_frozen=false,auction_case=NULL,auction_state='none',auction_due=NULL WHERE corporation_id=$1`,[id,stock,debt,external,online,mode,at+H,reserve]);
    await db.query('UPDATE wave1_training_events SET corporate_remaining=0 WHERE corporation_id=$1',[id]);
    await depositCorporate(db,id,stock,at,'QA_OPENING');
    await db.query('UPDATE wave1_meter SET due_ms=$2,running_since=$3,accrued=0 WHERE corporation_id=$1',[id,at+H,online?at:null]);
    return at;
  }
  await fixture({debt:10,stock:100,external:20});
  const sale={amount:20,requestId:randomUUID()};
  const [a,b]=await Promise.all([recover('sell',sale),recover('sell',sale)]);
  assert.deepEqual(a,b);assert.equal(a.credits,'20');assert.equal(a.externalData,0);
  const payment={requestId:randomUUID()};
  const paid=await recover('pay',payment);assert.deepEqual(paid,await recover('pay',payment));
  assert.deepEqual([paid.debt,paid.credits,paid.online],[0,'10',false]);
  assert.equal((await me()).storedData,100);
  await recover('start',{node:ids.gpu});await recover('start',{node:ids.storage});
  let state=await me();assert.equal(state.online,true);
  // Align full service periods for the simultaneous complete-hour example.
  let at=Number((await one('SELECT next_storage FROM wave1_companies WHERE corporation_id=$1',[id])).next_storage)-H;
  await db.query('UPDATE wave1_meter SET due_ms=$2,running_since=$3 WHERE corporation_id=$1',[id,at+H,at]);
  await jump(at+H+100);state=await me();
  assert.deepEqual([state.credits,state.storedData],['45',95]);
  console.log('PASS AT-74 gateway sale, replay, payment, manual startup and full-hour balance');
  at=await fixture({cash:120,online:true});state=await me();
  assert.deepEqual([state.recovery.required,state.recovery.saleAt],[120,at+13*H]);
  await jump(at+12*H+100);state=await me();assert.deepEqual([state.credits,state.storedData],['0',60]);
  await jump(at+13*H+100);assert.equal((await me()).credits,'35');
  at=await fixture({cash:110,online:true});assert.equal((await me()).recovery.missing,'10');
  await jump(at+12*H+100);assert.equal((await me()).online,false);
  console.log('PASS AT-75 empty warehouse: 120 survives, 110 disconnects at hour 12');
  for(const [minutes,expected] of [[30,6],[15,10]]) {
    at=await fixture({cash:100,stock:100,online:true});
    await db.query('UPDATE wave1_companies SET next_storage=$2 WHERE corporation_id=$1',[id,at+20*M]);
    for(const [node,delay] of [[ids.gpu,10],[ids.storage,minutes]]) {
      await db.query('UPDATE wave1_meter SET due_ms=$2,running_since=$2::bigint-3600000 WHERE node_id=$1',[node,at+delay*M]);
    }
    assert.equal((await me()).recovery.required,expected);
    await jump(at+20*M+100);assert.equal((await me()).credits,String(145-expected));
  }
  at=await fixture({cash:100,stock:100,online:true});
  await db.query('UPDATE wave1_meter SET due_ms=$2,running_since=$2::bigint-900000,accrued=2700000 WHERE node_id=$1',[ids.gpu,at+15*M]);
  assert.equal((await me()).recovery.required,2);
  await jump(at+15*M+100);assert.equal((await me()).credits,'98');
  const meter=await one('SELECT accrued,due_ms FROM wave1_meter WHERE node_id=$1',[ids.gpu]);
  assert.deepEqual([Number(meter.accrued),Number(meter.due_ms)],[900000,at+75*M]);
  console.log('PASS AT-76 forecast matched staggered invoices, partial hour, carry and original anchor');
  await fixture({cash:14,reserve:5,debt:10,stock:100,mode:'accumulate'});
  state=await me();assert.ok(state.recovery.reason);assert.equal(state.recovery.free,'9');
  await recover('pay',{},409);await recover('sell',{amount:1},409);
  await request('/wave1/storage-mode',{mode:'monetize'},owner);
  assert.ok((await me()).recovery.saleAt);
  const player=(await request('/me',null,owner)).player.id;
  await db.query('UPDATE wave1_characters SET actions=0 WHERE player_id=$1',[player]);
  await db.query('UPDATE wave1_companies SET external_data=10 WHERE corporation_id=$1',[id]);
  await recover('sell',{amount:10},409);assert.equal((await me()).externalData,10);
  console.log('PASS AT-77 modes, empty gateway, no actions and reserved treasury (fixture)');
  at=await fixture({cash:500,stock:10,online:true,mode:'accumulate'});
  await request('/wave1/support',{requestId:randomUUID()},owner);
  await jump(at+H+100);
  state=await me();assert.equal(state.online,false);assert.ok(state.debt>=10);
  const protectedUntil=async()=>(await one('SELECT protection_until FROM wave1_companies WHERE corporation_id=$1',[id])).protection_until;
  // This fixture represents a fresh first outage; only a post-recovery cycle may arm immunity.
  assert.equal(await protectedUntil(),null);
  await db.query('UPDATE wave1_companies SET external_data=120 WHERE corporation_id=$1',[id]);
  await recover('sell',{amount:120});await recover('pay');
  owner=(await request('/auth/login',credentials)).accessToken;
  state=await me();assert.equal(state.online,false);assert.equal(state.debt,0);
  assert.ok(state.recovery.nodes.some(n=>n.kind==='support'&&!n.on));
  await recover('start',{node:ids.gpu});await recover('start',{node:ids.storage});
  const restarted=await me();assert.ok(restarted.recovery.nodes.some(n=>n.kind==='support'&&!n.on));await jump(restarted.recovery.now+H+200);await me();
  const protection=await protectedUntil();assert.ok(protection);
  await db.query('UPDATE corporations SET credits=0 WHERE id=$1',[id]);
  await jump(restarted.recovery.now+2*H+200);state=await me();
  assert.equal(state.online,false);assert.equal(await protectedUntil(),protection);
  // Queue two live HTTP requests behind the settlement lock, then let PostgreSQL
  // admit them in the observed order. Both requests are in flight before release.
  async function race(first) {
    await fixture({cash:100,debt:10,stock:7});
    const {caseId}=(await me()).auction;
    const second=first==='pay'?'publish':'pay';
    const keys={pay:randomUUID(),publish:randomUUID()};
    const args=action=>action==='publish'?{caseId,requestId:keys.publish}:{requestId:keys.pay};
    const gate=await db.connect();
    let settled;
    try {
      await gate.query('BEGIN');
      await gate.query('SELECT singleton FROM wave1_training_target WHERE singleton FOR UPDATE');
      async function queued(action) {
        for(let i=0;i<200;i++) {
          const waiter=await one("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND application_name=$1 AND wait_event_type='Lock'",['wave1:'+action]);
          if(waiter.n) return;
          await new Promise(done=>setTimeout(done,15));
        }
        throw Error('HTTP command did not reach the lock: '+action);
      }
      const winner=recover(first,args(first));winner.catch(()=>{});
      await queued(first);
      const loser=recover(second,args(second),409);loser.catch(()=>{});
      await queued(second);
      await gate.query('COMMIT');
      settled=await Promise.all([winner,loser]);
    } finally {await gate.query('ROLLBACK');gate.release();}
    const [win,lose]=settled;
    assert.deepEqual(await recover(first,args(first)),win);
    const lots=await db.query('SELECT * FROM wave1_auction_lots WHERE case_id=$1',[caseId]);
    const payments=await one("SELECT count(*)::int AS n FROM economy_transactions WHERE type='UPKEEP_REPAYMENT' AND idempotency_key LIKE $1",['%'+keys.pay]);
    state=await me();
    if(first==='pay') {
      assert.deepEqual([lose.error.code,lots.rowCount,payments.n,state.credits,state.debt,state.auction.caseId],['CASE_CLOSED',0,1,'90',0,null]);
    } else {
      assert.deepEqual([lose.error.code,lots.rowCount,payments.n,state.credits,state.debt,state.auction.state],['ASSETS_LOCKED',1,0,'100',10,'open']);
      const lot=lots.rows[0];
      assert.equal(win.lotId,lot.id);assert.equal(Number(lot.closes_ms)-Number(lot.opened_ms),24*H);
      assert.equal(lot.assets.length,3);assert.equal(lot.assets.find(x=>x.kind==='storage').stored,7);
      assert.deepEqual([lot.invested,lot.min_bid,lot.max_bid],['500','40','365']);
      const outsider=await company('Observer '+randomUUID());
      const reader=await invite(outsider,'q'+randomUUID().replaceAll('-','').slice(0,20),'OWNER');
      assert.ok((await request('/me',null,reader)).wave.auction.lots.some(x=>x.id===lot.id));
      await recover('start',{node:ids.gpu},409);
      const attempt={requestId:randomUUID(),lotId:lot.id,amount:lot.min_bid};
      const preview=await request('/wave1/bids',{...attempt,action:'bid-preview'},reader);
      const command={...attempt,companyId:outsider.id,action:'bid',forecastToken:preview.forecastToken};
      await dropBidBeforeDelivery(outsider.id,command);
      await jump(Number(lot.closes_ms)+20);
      const closed=await request('/wave1/bids',command,reader,409);
      assert.equal(closed.error.code,'LOT_CLOSED');
      assert.deepEqual(closed.lotResult,{id:lot.id,status:'unsold',winner:null,winnerName:null,price:null});
      assert.equal((await one('SELECT reserved_credits FROM wave1_companies WHERE corporation_id=$1',[outsider.id])).reserved_credits,'0');
      assert.equal((await one('SELECT count(*)::int AS n FROM wave1_bids WHERE lot=$1',[lot.id])).n,0);
      assert.equal((await one('SELECT status FROM wave1_auction_lots WHERE id=$1',[lot.id])).status,'unsold');
      console.log('PASS undelivered unsold: dropped 40 before delivery; retry after expiry has no winner, sale price, bid or reserve');
      console.log('PASS no-bid result: preview 40 then expiry, unsold, no winner, no price, reserve zero');
      state=await me();
      assert.equal((await one('SELECT status FROM wave1_auction_lots WHERE id=$1',[lot.id])).status,'unsold');
      assert.ok(!state.auction.lots.some(x=>x.id===lot.id));
      assert.equal((await one('SELECT storage_frozen FROM wave1_companies WHERE corporation_id=$1',[id])).storage_frozen,false);
    }
    console.log('PASS AT-78 simultaneous HTTP '+first+' first; loser='+lose.error.code+' lots='+lots.rowCount+' payments='+payments.n);
  }
  await race('pay');await race('publish');
  for(const [restore,limit] of [[false,7*24*H],[true,48*H]]) {
    at=await fixture({cash:0,debt:10});
    const pending=(await me()).auction;
    if(restore) await recover('restore',{caseId:pending.caseId});
    const waiting=(await me()).auction;
    assert.ok(Math.abs((Number(waiting.due)-at)-limit)<5000);
    await jump(Number(waiting.due)+100);
    state=await me();assert.equal(state.auction.state,'open');
    const lot=await one('SELECT reason FROM wave1_auction_lots WHERE case_id=$1',[pending.caseId]);
    assert.equal(lot.reason,restore?'recovery_timeout':'response_timeout');
    await jump(Number(state.auction.due)+100);await me();
  }
  await fixture({debt:200});
  const blocked=(await me()).auction;
  const result=await recover('publish',{caseId:blocked.caseId});
  assert.equal(result.auctionState,'blocked');
  assert.equal((await one('SELECT count(*)::int AS n FROM wave1_auction_lots WHERE case_id=$1',[blocked.caseId])).n,0);
  console.log('PASS auction eligibility, 7-day response, 48-hour recovery and no-bid expiry');
  console.log('PASS AT-78 COMPLETE: both database lock orders, replay, public lot, expiry, recovery and protection');
}
