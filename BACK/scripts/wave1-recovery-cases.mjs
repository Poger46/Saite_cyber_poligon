import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {depositCorporate} from '../src/storage-lots.mjs';

export async function checkRecovery({db,request,company,invite}) {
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
      storage_frozen=false WHERE corporation_id=$1`,[id,stock,debt,external,online,mode,at+H,reserve]);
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
  await db.query('UPDATE wave1_companies SET storage_frozen=true WHERE corporation_id=$1',[id]);
  await recover('pay',{},409);
  await db.query('UPDATE wave1_companies SET debt=0 WHERE corporation_id=$1',[id]);
  await recover('start',{node:ids.gpu},409);
  console.log('PASS AT-78 recovery state reread, second outage, single protection window and frozen-assets guard');
}
