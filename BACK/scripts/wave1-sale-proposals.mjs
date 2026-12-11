import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { withdraw,depositCorporate } from '../src/storage-lots.mjs';
import { settle } from '../src/wave1.mjs';

// Two L1 fleets share the same deadlines. Only the opening treasury differs.
async function outageFleet(db,company,since,freeAtStop) {
  const {id}=await company('Простой '+freeAtStop+' '+randomUUID().slice(0,8));
  const {rows:[w]}=await db.query('SELECT gpu_id,storage_id,stored_data FROM wave1_companies WHERE corporation_id=$1',[id]);
  await withdraw(db,id,w.stored_data);
  await db.query('UPDATE wave1_companies SET stored_data=0,next_storage=$2 WHERE corporation_id=$1',[id,since+3600000]);
  await db.query('UPDATE corporations SET credits=$2 WHERE id=$1',[id,freeAtStop+10]);
  for(const [kind,node,from] of [['gpu',w.gpu_id,since-20*60000],['storage',w.storage_id,since]]) {
    await db.query(`INSERT INTO wave1_meter(corporation_id,node_id,kind,due_ms,running_since)
      VALUES($1,$2,$3,$4,$5) ON CONFLICT(node_id) DO UPDATE SET due_ms=excluded.due_ms,running_since=excluded.running_since`,
      [id,node,kind,from+3600000,from]);
  }
  return {id,since,freeAtStop};
}

async function shortageState(db,{id}) {
  const {rows:[w]}=await db.query(`SELECT c.credits,w.stored_data,w.debt,w.reserved_credits,w.online,w.auction_case,w.auction_state,w.auction_due
    FROM wave1_companies w JOIN corporations c ON c.id=w.corporation_id WHERE c.id=$1`,[id]);
  const nodes=(await db.query(`SELECT m.kind,m.running_since,d.amount AS arrears FROM wave1_meter m
    LEFT JOIN wave1_node_arrears d ON d.node_id=m.node_id AND d.company=m.corporation_id
    WHERE m.corporation_id=$1 ORDER BY m.kind`,[id])).rows;
  const bills=(await db.query(`SELECT m.kind,e.type,e.amount,e.balance_after,e.idempotency_key FROM economy_transactions e
    JOIN wave1_meter m ON m.node_id=e.entity_id WHERE e.corporation_id=$1 AND e.type IN ('NODE_UPKEEP','UPKEEP_DEBT')
    ORDER BY split_part(e.idempotency_key,':',4)::bigint`,[id])).rows;
  const batches=(await db.query("SELECT game_ms,amount FROM wave1_training_events WHERE corporation_id=$1 AND kind='PRODUCTION' ORDER BY game_ms",[id])).rows;
  return {w,nodes,bills,batches};
}

async function checkOutageDefault(db,fleet) {
  const {since,freeAtStop}=fleet;
  const low=freeAtStop===6,stop=low?120:160;
  const timeout=Date.now()+20000;
  let state=await shortageState(db,fleet);
  while(!state.w.auction_case && Date.now()<timeout) {await delay(200);state=await shortageState(db,fleet);}
  const {w,nodes,bills,batches}=state;
  assert.ok(w.auction_case);assert.equal(w.auction_state,'awaiting');
  assert.equal(Number(w.auction_due),since+(stop+7*24*60)*60000);
  assert.equal(Number(w.credits),0);assert.equal(w.debt,low?6:8);assert.equal(w.stored_data,10);assert.equal(w.online,false);
  assert.deepEqual(nodes.map(n=>[n.kind,n.running_since,Number(n.arrears)]),[['gpu',null,low?2:6],['storage',null,low?4:2]]);
  const entries=bills.map(e=>[(Number(e.idempotency_key.split(':').at(-1))-since)/60000,e.kind,e.type,Number(e.amount),Number(e.balance_after)]);
  const expected=[[40,'gpu','NODE_UPKEEP',-6,freeAtStop+4],[60,'storage','NODE_UPKEEP',-4,freeAtStop],[100,'gpu','NODE_UPKEEP',-6,freeAtStop-6]];
  if(low) expected.push([120,'storage','UPKEEP_DEBT',0,0],[160,'gpu','UPKEEP_DEBT',0,0]);
  else expected.push([120,'storage','NODE_UPKEEP',-4,0],[160,'gpu','UPKEEP_DEBT',0,0],[180,'storage','UPKEEP_DEBT',0,0]);
  assert.deepEqual(entries,expected);
  assert.deepEqual(batches.map(b=>[(Number(b.game_ms)-since)/60000,b.amount]),[[60,5],[120,5]]);
  return state;
}

async function checkOutageRecovery(db,request,fleet) {
  const {id,owner,freeAtStop}=fleet;
  const debt=freeAtStop===6?6:8;
  const view=async()=>(await request('/me',null,owner)).wave;
  const act=(action,fields={},status=200)=>request('/wave1/recovery',{action,requestId:randomUUID(),...fields},owner,status);
  const before=await view();
  assert.deepEqual([before.credits,before.recovery.free,before.debt,before.storedData,before.mode],['0','0',debt,10,'accumulate']);
  const nodes=Object.fromEntries(before.recovery.nodes.map(n=>[n.kind,n.id]));
  assert.deepEqual(Object.keys(nodes).sort(),['gpu','storage']);
  assert.ok(before.recovery.nodes.every(n=>!n.on));
  const needed=before.debt-Number(before.recovery.free); // The gateway pays one credit per unit.
  assert.ok(before.externalData>=needed);
  const partial=await act('sell',{amount:needed-1});
  assert.equal(partial.credits,String(debt-1));
  assert.equal((await act('pay',{},409)).error.code,'DEBT_PAYMENT');
  assert.equal((await act('start',{node:nodes.gpu},409)).error.code,'START_UNAVAILABLE');
  const short=await view();
  assert.deepEqual([short.debt,short.credits,short.externalData,short.storedData],[debt,String(debt-1),before.externalData-needed+1,10]);
  const covered=await act('sell',{amount:1});
  assert.equal(covered.credits,String(debt));
  const paid=await act('pay');
  assert.deepEqual([paid.debt,paid.credits,paid.online,paid.auctionState],[0,before.recovery.afterDebt,false,'none']);
  assert.equal((await act('start',{node:nodes.storage},409)).error.code,'GPU_REQUIRED');
  await act('start',{node:nodes.gpu});
  await act('start',{node:nodes.storage});
  const final=await view(), snapshot=await shortageState(db,fleet);
  assert.deepEqual([final.debt,final.credits,final.online,final.storedData,final.externalData],[0,'0',true,10,before.externalData-needed]);
  assert.ok(final.recovery.nodes.every(n=>n.on));
  assert.equal(snapshot.w.auction_case,null);
  assert.ok(snapshot.nodes.every(n=>n.running_since!==null && n.arrears===null));
  const entries=(await db.query(`SELECT type,amount::int AS value FROM economy_transactions
    WHERE corporation_id=$1 AND type IN ('GATEWAY_SALE','UPKEEP_REPAYMENT') ORDER BY type,amount`,[id])).rows;
  assert.deepEqual(entries,[{type:'GATEWAY_SALE',value:1},{type:'GATEWAY_SALE',value:needed-1},{type:'UPKEEP_REPAYMENT',value:-debt}]);
  console.log(`PASS AT-63 outage recovery: debt=${debt}, predicted=${needed}, sold=${before.externalData-final.externalData}, one unit short refused, case cleared, nodes=2 online, cash=0, stock=10, gateway=${before.externalData}->${final.externalData}`);
}

async function fundFirstBills(db,request,fleet) {
  const {id,owner,since,freeAtStop,shortBy}=fleet;
  const meters=(await db.query('SELECT kind,due_ms,accrued,running_since FROM wave1_meter WHERE corporation_id=$1 ORDER BY due_ms',[id])).rows;
  // Independent calculation from the meter balances saved at restart, including fractional upkeep.
  const fees=meters.map(m=>Math.floor((Number(m.accrued)+(Number(m.due_ms)-Number(m.running_since))*(m.kind==='gpu'?6:4))/3600000));
  assert.deepEqual(meters.map(m=>[m.kind,(Number(m.due_ms)-since)/60000]),[['gpu',220],['storage',240]]);
  assert.deepEqual(fees,[3,freeAtStop===6?3:4]);
  const amount=fees[0]+fees[1]-shortBy;
  const receipt=await request('/wave1/recovery',{action:'sell',requestId:randomUUID(),amount},owner);
  assert.equal(receipt.credits,String(amount));
  const {wave}=await request('/me',null,owner);
  const expectedStop=since+(shortBy?240:280)*60000;
  assert.equal(wave.recovery.storageForecast.disconnectAt,expectedStop);
  assert.equal(wave.recovery.problem.at,expectedStop);
  assert.equal(wave.recovery.problem.node,wave.recovery.nodes.find(n=>n.kind===(shortBy?'storage':'gpu')).id);
  return {fees,amount,expectedStop};
}

async function checkFirstBill(db,request,fleet,minute) {
  const {since,owner,shortBy,freeAtStop,forecast:{fees,amount,expectedStop}}=fleet;
  const {wave}=await request('/me',null,owner);
  const {bills,nodes,w}=await shortageState(db,fleet);
  const entries=bills.map(e=>[(Number(e.idempotency_key.split(':').at(-1))-since)/60000,e.kind,e.type,Number(e.amount),Number(e.balance_after)])
    .filter(([t])=>t>185);
  const afterGpu=amount-fees[0];
  const expected=[[220,'gpu','NODE_UPKEEP',-fees[0],afterGpu]];
  const missed=minute===240 && shortBy===1;
  if(minute===240) expected.push([240,'storage',missed?'UPKEEP_DEBT':'NODE_UPKEEP',missed?0:-fees[1],missed?afterGpu:0]);
  assert.deepEqual(entries,expected);
  assert.deepEqual([Number(wave.credits),wave.debt,wave.storedData,wave.online],
    [expected.at(-1)[4],missed?fees[1]:0,10,!missed]);
  assert.ok(nodes.every(n=>(n.running_since!==null)===!missed));
  assert.equal(Boolean(w.auction_case),missed);
  if(missed) assert.equal(Number(w.auction_due)-7*24*3600000,expectedStop);
  if(minute===240) console.log(`PASS AT-63 first bills: originalDebt=${freeAtStop===6?6:8}, shortBy=${shortBy}, sold=${amount}, GPU@220=${fees[0]}, storage@240=${fees[1]}, cash=${wave.credits}, debt=${wave.debt}, online=${wave.online}, stock=${wave.storedData}, forecastDisconnect=+${(expectedStop-since)/60000}`);
}

async function checkUnfundedGpuBill(db,request,fleets,at,since) {
  const stop=since+280*60000;
  const plans=[];
  const sales=async(id)=>(await db.query("SELECT id FROM economy_transactions WHERE corporation_id=$1 AND type IN ('GATEWAY_SALE','STORAGE_INCOME') ORDER BY id",[id])).rows;
  for(const fleet of fleets) {
    const {wave}=await request('/me',null,fleet.owner);
    const gpu=wave.recovery.nodes.find(n=>n.kind==='gpu');
    assert.deepEqual([wave.mode,wave.online,wave.storedData,wave.credits,wave.debt],['accumulate',true,10,'0',0]);
    assert.deepEqual([gpu.due,wave.recovery.problem.node,wave.recovery.problem.at,wave.recovery.storageForecast.disconnectAt],[stop,gpu.id,stop,stop]);
    const row=(await db.query('SELECT next_storage FROM wave1_companies WHERE corporation_id=$1',[fleet.id])).rows[0];
    const cycle=Number(row.next_storage);
    assert.equal(Math.floor((cycle-since)/60000),245);
    plans.push({fleet,cycle,salesBefore:await sales(fleet.id)});
  }
  // Both production deadlines have passed at +279, but the GPU invoice has not.
  for(const minute of [279,280]) {
    await at(since+minute*60000);
    const missed=minute===280;
    for(const {fleet,cycle,salesBefore} of plans) {
      const {wave}=await request('/me',null,fleet.owner);
      const {batches,bills,nodes,w}=await shortageState(db,fleet);
      assert.deepEqual(batches.filter(b=>Number(b.game_ms)>since+240*60000).map(b=>[Number(b.game_ms),b.amount]),[[cycle,5]]);
      const recent=bills.filter(e=>Number(e.idempotency_key.split(':').at(-1))>since+240*60000);
      assert.deepEqual(recent.map(e=>[Number(e.idempotency_key.split(':').at(-1)),e.kind,e.type,Number(e.balance_after)]),
        missed?[[stop,'gpu','UPKEEP_DEBT',0]]:[]);
      assert.deepEqual([wave.online,wave.credits,wave.storedData,wave.debt],[!missed,'0',15,missed?6:0]);
      assert.deepEqual(nodes.map(n=>[n.kind,n.running_since!==null,Number(n.arrears)]),[['gpu',!missed,missed?6:0],['storage',!missed,0]]);
      assert.deepEqual(await sales(fleet.id),salesBefore);
      if(missed) {
        assert.ok(w.auction_case);
        assert.equal(Number(w.auction_due)-7*24*3600000,stop);
        console.log(`PASS AT-63 unfunded GPU: originalDebt=${fleet.freeAtStop===6?6:8}, batchAt=+${((cycle-since)/60000).toFixed(2)}, +5 stock=15, both online at +279, forecast=actual GPU at +280, both offline, cash=0, new debt=6, no further sales`);
      } else assert.equal(w.auction_case,null);
    }
  }
}

async function checkStoppedStorageBill(db,request,fleets,at,since) {
  const hour=3600000, workedMs=40*60000, due=since+300*60000;
  const meter=async id=>(await db.query("SELECT due_ms,accrued,running_since FROM wave1_meter WHERE corporation_id=$1 AND kind='storage'",[id])).rows[0];
  const plans=[];
  for(const fleet of fleets) {
    const before=await shortageState(db,fleet), frozen=await meter(fleet.id);
    assert.equal(before.w.debt,6);
    assert.equal(frozen.running_since,null);
    assert.equal(Number(frozen.due_ms),due);
    const accrued=Number(frozen.accrued), carry=accrued-workedMs*4;
    assert.ok(carry>=0 && carry<hour);
    plans.push({fleet,before,accrued,carry,fee:Math.floor(accrued/hour)});
  }
  for(const minute of [299,300]) {
    await at(since+minute*60000);
    for(const {fleet,before,accrued,carry,fee} of plans) {
      const {wave}=await request('/me',null,fleet.owner);
      const result=await shortageState(db,fleet), after=await meter(fleet.id);
      const billed=minute===300;
      const charge=billed?fee:0;
      assert.deepEqual([wave.online,wave.storedData,wave.credits,wave.debt],[false,15,'0',6+charge]);
      assert.deepEqual(result.nodes.map(n=>[n.kind,n.running_since,Number(n.arrears)]),[['gpu',null,6],['storage',null,charge]]);
      assert.deepEqual([result.w.auction_case,result.w.auction_due,result.batches],[before.w.auction_case,before.w.auction_due,before.batches]);
      assert.deepEqual(result.bills.slice(0,before.bills.length),before.bills);
      assert.deepEqual(result.bills.slice(before.bills.length).map(e=>[e.kind,e.type,Number(e.idempotency_key.split(':').at(-1)),Number(e.amount),Number(e.balance_after)]),
        billed?[['storage','UPKEEP_DEBT',due,0,0]]:[]);
      assert.deepEqual([Number(after.accrued),Number(after.due_ms),after.running_since],[accrued-charge*hour,billed?due+hour:due,null]);
      if(billed) console.log(`PASS AT-63 stopped storage: originalDebt=${fleet.freeAtStop===6?6:8}, carry=${carry}/${hour}, worked=40min, predicted=${fee}, actual=${result.w.debt-before.w.debt}, at=+300, total=${wave.debt}, stock=15, cash=0, same case`);
    }
  }
}

async function sellBeforeStorageBill(request,fleet,since,before) {
  const stop=since+360*60000, nextGpu=since+400*60000;
  const node=kind=>before.recovery.nodes.find(n=>n.kind===kind).id;
  assert.deepEqual([before.credits,before.recovery.problem.node,before.recovery.problem.at,before.recovery.storageForecast.disconnectAt],
    ['3',node('storage'),stop,stop]);
  const sold=await request('/wave1/recovery',{action:'sell',amount:1,requestId:randomUUID()},fleet.owner);
  assert.deepEqual([sold.credits,sold.externalData],['4',before.externalData-1]);
  const {wave}=await request('/me',null,fleet.owner);
  assert.equal(Math.floor((wave.recovery.now-since)/60000),359);
  assert.deepEqual([wave.credits,wave.storedData,wave.recovery.problem.node,wave.recovery.problem.at,wave.recovery.storageForecast.disconnectAt],
    ['4',15,node('gpu'),nextGpu,nextGpu]);
}

async function checkSaleOneMinuteBeforeBill({c,command,state,setTime,fleet,oldDebt,meters,billMinute}) {
  const [gpu,storage]=meters;
  const deadline=Number(storage.due_ms), nextGpu=Number(gpu.due_ms)+3600000;
  setTime(deadline-60000);
  const before=await state();
  assert.deepEqual([before.recovery.now,before.credits,before.storedData,before.recovery.problem.node,before.recovery.problem.at,before.recovery.storageForecast.disconnectAt],
    [deadline-60000,'3',15,storage.node_id,deadline,deadline]);
  const sale=await command('sell',{amount:1});
  assert.deepEqual([sale.credits,sale.externalData],['4',before.externalData-1]);
  const updated=await state();
  assert.deepEqual([updated.recovery.now,updated.recovery.problem.node,updated.recovery.problem.at,updated.recovery.storageForecast.disconnectAt],
    [deadline-60000,gpu.node_id,nextGpu,nextGpu]);
  const cycle=Number((await c.query('SELECT next_storage FROM wave1_companies WHERE corporation_id=$1',[fleet.id])).rows[0].next_storage);
  assert.ok(cycle>deadline && cycle<nextGpu);
  setTime(deadline);
  const billed=await state();
  assert.deepEqual([billed.credits,billed.debt,billed.storedData,billed.online],['0',0,15,true]);
  const invoice=(await c.query('SELECT type,amount::int,balance_after::int FROM economy_transactions WHERE corporation_id=$1 AND idempotency_key=$2',
    [fleet.id,`wave1:${storage.node_id}:NODE_UPKEEP:${deadline}`])).rows;
  assert.deepEqual(invoice,[{type:'NODE_UPKEEP',amount:-4,balance_after:0}]);
  setTime(cycle);
  const complete=await state();
  const {w,nodes,batches}=await shortageState(c,fleet);
  assert.deepEqual([complete.credits,complete.debt,complete.storedData,w.auction_case],['0',0,20,null]);
  assert.ok(nodes.every(n=>n.running_since!==null && n.arrears===null));
  assert.deepEqual(batches.filter(b=>Number(b.game_ms)>=deadline).map(b=>[Number(b.game_ms),b.amount]),[[cycle,5]]);
  console.log(`PASS AT-63 sale at ${billMinute-1}: previous debt=${oldDebt}, sold 9+1, forecast storage@${billMinute} -> GPU@${billMinute+40}, paid 4, both online, cash=0 debt=0, batch +5 at bill+${cycle-deadline}ms, stock=20`);
}

async function checkRecoveryAfterExactSale(c,timed,opts,fleet,oldDebt,due,start,setTime,minute) {
  const command=(action,fields={})=>settle(timed,fleet.id,{...opts,recovery:{action,requestId:randomUUID(),...fields}});
  const state=()=>settle(timed,fleet.id,opts);
  const meters=(await c.query('SELECT node_id,kind,due_ms,accrued,running_since FROM wave1_meter WHERE corporation_id=$1 ORDER BY due_ms',[fleet.id])).rows;
  assert.deepEqual(meters.map(m=>[m.kind,Number(m.due_ms)-due,m.running_since]),[['gpu',40*60000,null],['storage',60*60000,null]]);
  const fees=meters.map(m=>Math.floor((Number(m.accrued)+(Number(m.due_ms)-start)*(m.kind==='gpu'?6:4))/3600000));
  const reserve=fees[0]+fees[1];
  const paid=await command('pay');
  assert.deepEqual([paid.debt,paid.credits,paid.auctionState,paid.online],[0,'0','none',false]);
  for(const m of meters) await command('start',{node:m.node_id});
  const started=await state();
  assert.deepEqual([started.online,started.storedData,started.credits],[true,15,'0']);
  assert.ok(started.recovery.nodes.every(n=>n.on));
  await c.query('SAVEPOINT restarted_after_exact_sale');
  for(const shortBy of [1,0]) {
    setTime(start);
    const units=reserve-shortBy;
    const sale=await command('sell',{amount:units});
    assert.deepEqual([sale.credits,sale.externalData],[String(units),started.externalData-units]);
    const forecast=(await state()).recovery;
    const storageDue=Number(meters[1].due_ms);
    if(shortBy) assert.deepEqual([forecast.problem.node,forecast.problem.at,forecast.storageForecast.disconnectAt],
      [meters[1].node_id,storageDue,storageDue]);
    else assert.ok(forecast.storageForecast.disconnectAt>storageDue);
    for(const m of meters) {
      setTime(Number(m.due_ms));
      const current=await state();
      const last=m.kind==='storage', missed=last && shortBy===1;
      const left=last && !missed?0:fees[1]-shortBy;
      assert.deepEqual([current.debt,Number(current.credits),current.online,current.storedData],[missed?fees[1]:0,left,!missed,15]);
      assert.ok(current.recovery.nodes.every(n=>n.on===!missed));
      if(shortBy && m.kind==='gpu') {
        assert.deepEqual([units,fees[0],current.credits],[9,6,'3']);
        await c.query('SAVEPOINT before_gateway_top_up');
        await checkSaleOneMinuteBeforeBill({c,command,state,setTime,fleet,oldDebt,meters,billMinute:minute+60});
        await c.query('ROLLBACK TO before_gateway_top_up');
        await c.query('RELEASE SAVEPOINT before_gateway_top_up');
      }
      if(minute===360 && shortBy && m.kind==='gpu') {
        await c.query('SAVEPOINT after_gpu_400');
        const cycle=Number((await c.query('SELECT next_storage FROM wave1_companies WHERE corporation_id=$1',[fleet.id])).rows[0].next_storage);
        await verifyExactStorageSale(c,timed,opts,fleet,oldDebt,cycle,storageDue,setTime,420);
        await checkRecoveryAfterExactSale(c,timed,opts,fleet,oldDebt,storageDue,cycle+1,setTime,420);
        await c.query('ROLLBACK TO after_gpu_400');
      }
    }
    const {bills}=await shortageState(c,fleet);
    const entries=bills.filter(e=>Number(e.idempotency_key.split(':').at(-1))>due);
    assert.deepEqual(entries.map(e=>[e.kind,e.type,Number(e.amount),Number(e.balance_after)]),[
      ['gpu','NODE_UPKEEP',-fees[0],fees[1]-shortBy],
      ['storage',shortBy?'UPKEEP_DEBT':'NODE_UPKEEP',shortBy?0:-fees[1],shortBy?fees[1]-1:0]]);
    if(shortBy) await c.query('ROLLBACK TO restarted_after_exact_sale');
  }
  await c.query('RELEASE SAVEPOINT restarted_after_exact_sale');
  console.log(`PASS AT-63 recovery after exact sale: previous debt=${oldDebt}, minute=${minute}, pay 4 leaves 0, predicted=actual extra sale ${reserve}, GPU@${minute+40}=${fees[0]}, storage@${minute+60}=${fees[1]}, cash=0 debt=0 both on, one less fails at storage with cash=${fees[1]-1} debt=${fees[1]}`);
}

async function checkSaleAtStorageDeadline(db,fleet,debt,cycle,due) {
  const c=await db.connect();
  // Use the ordinary settlement code with an exact game-clock reading. Roll back this branch
  // so the unfunded control continues from the same company, balances and billing anchors.
  const clockRead='SELECT floor(extract(epoch FROM (clock_timestamp()-epoch))*1000)::bigint AS ms FROM wave1_clock';
  let now=due-1;
  const timed={query:(sql,...args)=>sql===clockRead?c.query('SELECT $1::bigint AS ms',[now]):c.query(sql,...args)};
  try {
    await c.query('BEGIN');
    assert.match((await c.query('SELECT current_database() AS name')).rows[0].name,/^qa_recovery_[0-9a-f]{12}$/);
    const actors=(await c.query('SELECT DISTINCT actor FROM wave1_recovery_receipts WHERE corporation_id=$1',[fleet.id])).rows;
    assert.equal(actors.length,1);
    const opts={actorId:actors[0].actor,fail:(_status,code)=>{throw Error(code);}};
    await verifyExactStorageSale(c,timed,opts,fleet,debt,cycle,due,t=>{now=t;},360);
    await checkRecoveryAfterExactSale(c,timed,opts,fleet,debt,due,now,t=>{now=t;},360);
  } finally {try {await c.query('ROLLBACK');} finally {c.release();}}
}

async function verifyExactStorageSale(c,timed,opts,fleet,debt,cycle,due,setTime,minute) {
  setTime(due-1);
  const before=await settle(timed,fleet.id,opts);
  const storage=before.recovery.nodes.find(n=>n.kind==='storage').id;
  assert.deepEqual([before.recovery.now,before.credits,before.debt,before.recovery.problem.node,before.recovery.problem.at,before.recovery.storageForecast.disconnectAt],
    [due-1,'3',0,storage,due,due]);
  const requestId=randomUUID();
  setTime(due);
  const sold=await settle(timed,fleet.id,{...opts,recovery:{action:'sell',amount:1,requestId}});
  assert.deepEqual([sold.credits,sold.debt,sold.online],['4',4,false]);
  const {rows:[company]}=await c.query('SELECT gateway_id FROM wave1_companies WHERE corporation_id=$1',[fleet.id]);
  const {rows:entries}=await c.query(`SELECT type,amount::int,balance_after::int FROM economy_transactions
    WHERE corporation_id=$1 AND idempotency_key IN ($2,$3) ORDER BY balance_after`,
    [fleet.id,`wave1:${storage}:UPKEEP_DEBT:${due}`,`wave1:${company.gateway_id}:GATEWAY_SALE:${requestId}`]);
  assert.deepEqual(entries,[{type:'UPKEEP_DEBT',amount:0,balance_after:3},{type:'GATEWAY_SALE',amount:1,balance_after:4}]);
  setTime(cycle+1);
  const after=await settle(timed,fleet.id,opts);
  const {w,nodes,batches}=await shortageState(c,fleet);
  assert.deepEqual([after.recovery.now,after.storedData,after.credits,after.debt,after.online],[cycle+1,15,'4',4,false]);
  assert.deepEqual(nodes.map(n=>[n.kind,n.running_since,Number(n.arrears)]),[['gpu',null,0],['storage',null,4]]);
  assert.ok(w.auction_case);
  assert.equal(Number(w.auction_due)-7*24*3600000,due);
  assert.ok(cycle>due && batches.every(b=>Number(b.game_ms)<due));
  console.log(`PASS AT-63 sale exactly at ${minute}: previous debt=${debt}, forecast=storage@${minute}, bill first at cash 3, sale +1 then cash 4, unpaid 4, both offline, scheduled production +${cycle-due}ms skipped, stock 15`);
}

async function checkRecoveryAfter300(db,request,fleets,at,since) {
  const plans=[];
  for(const fleet of fleets) {
    const {id,owner}=fleet;
    const {wave}=await request('/me',null,owner);
    const debt=fleet.freeAtStop===6?9:8;
    assert.deepEqual([wave.debt,wave.credits,wave.online,wave.storedData,wave.mode],[debt,'0',false,15,'accumulate']);
    const meters=(await db.query('SELECT node_id,kind,due_ms,accrued,running_since FROM wave1_meter WHERE corporation_id=$1 ORDER BY due_ms',[id])).rows;
    assert.deepEqual(meters.map(m=>[m.kind,Number(m.due_ms),m.running_since]),[['gpu',since+340*60000,null],['storage',since+360*60000,null]]);
    const rates={gpu:6,storage:4};
    const fee=(m,start)=>Math.floor((Number(m.accrued)+(Number(m.due_ms)-start)*rates[m.kind])/3600000);
    const fees=meters.map(m=>fee(m,wave.recovery.now));
    const needed=debt+fees[0]+fees[1]-fleet.shortAfter300;
    assert.deepEqual(fees,[4,4]);
    const act=(action,fields={})=>request('/wave1/recovery',{action,requestId:randomUUID(),...fields},owner);
    const sale=await act('sell',{amount:needed});
    assert.deepEqual([sale.credits,sale.externalData],[String(needed),wave.externalData-needed]);
    const paid=await act('pay');
    assert.deepEqual([paid.debt,paid.credits,paid.auctionState],[0,String(needed-debt),'none']);
    for(const m of meters) await act('start',{node:m.node_id});
    const started=(await request('/me',null,owner)).wave;
    assert.deepEqual([started.online,started.storedData,started.credits],[true,15,String(needed-debt)]);
    assert.ok(started.recovery.nodes.every(n=>n.on));
    const billAt=since+360*60000;
    const {rows:[row]}=await db.query('SELECT next_storage FROM wave1_companies WHERE corporation_id=$1',[id]);
    const cycle=Number(row.next_storage);
    assert.ok(cycle>billAt);
    if(fleet.shortAfter300) {
      assert.deepEqual([started.recovery.storageForecast.disconnectAt,started.recovery.problem.at,started.recovery.problem.node],
        [billAt,billAt,meters[1].node_id]);
    } else assert.ok(started.recovery.storageForecast.disconnectAt>billAt);
    plans.push({fleet,debt,fees,needed,cycle});
  }
  for(const minute of [340,359,360]) {
    await at(since+minute*60000);
    for(const {fleet,debt,fees,needed,cycle} of plans) {
      const {wave}=await request('/me',null,fleet.owner);
      const {w,nodes,bills,batches}=await shortageState(db,fleet);
      const actual=bills.map(e=>[(Number(e.idempotency_key.split(':').at(-1))-since)/60000,e.kind,e.type,Number(e.amount),Number(e.balance_after)])
        .filter(([t])=>t>300);
      const left=fees[1]-fleet.shortAfter300;
      const missed=minute===360 && fleet.shortAfter300===1 && !fleet.topUp;
      const expected=[[340,'gpu','NODE_UPKEEP',-fees[0],left]];
      if(minute===360) expected.push(missed?[360,'storage','UPKEEP_DEBT',0,left]:[360,'storage','NODE_UPKEEP',-fees[1],0]);
      assert.deepEqual(actual,expected);
      assert.deepEqual([wave.online,wave.debt,Number(wave.credits),Boolean(w.auction_case)],[!missed,missed?fees[1]:0,expected.at(-1)[4],missed]);
      assert.ok(nodes.every(n=>(n.running_since!==null)===!missed));
      assert.deepEqual(nodes.map(n=>[n.kind,Number(n.arrears)]),[['gpu',0],['storage',missed?fees[1]:0]]);
      if(fleet.shortAfter300 && !(fleet.topUp && minute===360)) {
        assert.equal(wave.storedData,15);
        assert.ok(batches.every(b=>Number(b.game_ms)<since+300*60000));
        if(missed) assert.equal(Number(w.auction_due)-7*24*3600000,since+360*60000);
      } else if(minute===360 && !fleet.topUp) console.log(`PASS AT-63 recovery after 300: debt=${debt}, predicted sale=actual sale=${needed}, forecast=actual GPU@340=${fees[0]} storage@360=${fees[1]}, cash=0, debt cleared, both online`);
      if(minute===359 && fleet.topUp) await sellBeforeStorageBill(request,fleet,since,wave);
      if(minute===359 && fleet.shortAfter300 && !fleet.topUp) await checkSaleAtStorageDeadline(db,fleet,debt,cycle,since+360*60000);
    }
  }
  await at(Math.max(...plans.map(p=>p.cycle))+1000);
  for(const {fleet,cycle,debt,needed} of plans) {
    const {wave}=await request('/me',null,fleet.owner);
    const {batches}=await shortageState(db,fleet);
    const produced=batches.filter(b=>Number(b.game_ms)>since+300*60000).map(b=>[Number(b.game_ms),b.amount]);
    const stopped=fleet.shortAfter300 && !fleet.topUp;
    assert.deepEqual(produced,stopped?[]:[[cycle,5]]);
    assert.equal(wave.storedData,stopped?15:20);
    if(stopped) console.log(`PASS AT-63 short recovery after 300: debt=${debt}, sold=${needed}, cash after pay=7, GPU@340 paid 4, both on at +359, forecast=actual storage@360 unpaid 4, both off, cash=3, new debt=4, scheduled batch +${((cycle-since)/60000).toFixed(4)} cancelled, stock=15`);
    if(fleet.topUp) {
      assert.deepEqual([wave.credits,wave.debt,wave.recovery.nodes.every(n=>n.on)],['0',0,true]);
      console.log(`PASS AT-63 top-up at 359: debt=${debt}, sold=${needed}+1, forecast storage@360 -> GPU@400, storage paid 4, cash=0, debt=0, both online, batch=5 stock=20`);
    }
  }
}

async function checkColdStart({db,request,origin,browserRun,owner,seller,sale,gpu,restart,company,invite}) {
  const hour=3600000;
  const wave=async()=>(await request('/me',null,owner)).wave;
  const at=t=>db.query("UPDATE wave1_clock SET epoch=clock_timestamp()-($1::bigint*interval '1 millisecond')",[t]);
  const {cmd,receipt:r}=await browserRun({origin,token:owner,scenario:'replacement-storage',node:sale});
  assert.equal(r.online,false);assert.equal(r.firstCycle,null);assert.equal(r.firstBill,null);
  const pendingBill=async()=>(await db.query('SELECT due_ms FROM wave1_meter WHERE node_id=$1',[r.node])).rows[0].due_ms;
  assert.equal(await pendingBill(),null);
  const migrate=await readFile(new URL('../sql/021_first_storage_start.sql',import.meta.url),'utf8');
  // Recreate a pre-021 purchase on the disposable restore and verify its original receipt still works.
  await db.query('UPDATE wave1_meter SET due_ms=acquired_ms+3600000 WHERE node_id=$1',[r.node]);
  await db.query(migrate);assert.equal(await pendingBill(),null);
  assert.deepEqual(await request('/wave1/replacement-storage',cmd,owner),r);
  const recover=(command,status=200)=>request('/wave1/recovery',command,owner,status);
  const start=node=>({action:'start',node,requestId:randomUUID()});
  const storageStart=start(r.node);
  assert.equal((await recover(storageStart,409)).error.code,'GPU_REQUIRED');
  const bills=async()=>(await db.query("SELECT amount,idempotency_key FROM economy_transactions WHERE entity_id=$1 AND type='NODE_UPKEEP'",[r.node])).rows;
  const batches=async()=>(await db.query("SELECT game_ms,amount FROM wave1_training_events WHERE corporation_id=$1 AND kind='PRODUCTION' AND game_ms>=$2",[seller.id,r.at])).rows;
  const empty=async(on)=>{
    const w=await wave();
    assert.equal(w.storedData,0);assert.equal(w.online,on);assert.equal(w.debt,0);
    assert.equal(w.recovery.nodes.find(n=>n.primary).id,r.node);
    assert.equal((await bills()).length,0);assert.equal((await batches()).length,0);return w;
  };
  const paid=await empty(false);
  await at(r.at+2*hour+10*60000);
  assert.equal((await empty(false)).credits,paid.credits);
  await recover(start(gpu.id));
  await at(r.at+3*hour+25*60000);
  const gpuOnly=await empty(false);
  assert.equal(gpuOnly.recovery.nodes.find(n=>n.id===gpu.id).on,true);
  const gpuBills=(await db.query("SELECT count(*)::int AS n FROM economy_transactions WHERE entity_id=$1 AND type='NODE_UPKEEP' AND created_at >= (SELECT created_at FROM economy_transactions WHERE entity_id=$2 AND type='SERVER_PURCHASE')",[gpu.id,r.node])).rows[0].n;
  assert.ok(gpuBills>0);
  const started=await recover(storageStart);
  const m=(await db.query('SELECT running_since,due_ms FROM wave1_meter WHERE node_id=$1',[r.node])).rows[0];
  const since=Number(m.running_since),due=since+hour;
  const fleets=[];
  for(const balance of [6,10]) fleets.push(await outageFleet(db,company,since,balance));
  const recoveryFleets=[];
  for(const balance of [6,10]) for(const [shortBy,shortAfter300,topUp=false] of [[0,0],[1,0],[0,1],[0,1,true]]) {
    const fleet=await outageFleet(db,company,since,balance);
    fleet.shortBy=shortBy;
    fleet.shortAfter300=shortAfter300;
    fleet.topUp=topUp;
    if(shortAfter300 && !topUp) fleet.owner=await invite(fleet,'recover_'+randomUUID().slice(0,8),'OWNER');
    recoveryFleets.push(fleet);
  }
  await db.query(migrate);assert.equal(Number(await pendingBill()),due);
  console.log('AT-63 cold start: scheduled first invoice '+Math.round((Number(m.due_ms)-since)/60000)+' minutes after storage start');
  const schedule=async()=>(await db.query(`SELECT w.stored_data,w.online,w.next_storage,m.running_since,m.due_ms
    FROM wave1_companies w JOIN wave1_meter m ON w.storage_id=m.node_id
    WHERE w.corporation_id=$1 AND m.node_id=$2`,[seller.id,r.node])).rows[0];
  await at(since+30*60000);
  const before=await schedule();
  assert.equal(before.online,true);assert.equal(before.stored_data,0);
  assert.equal(Number(before.running_since),since);assert.equal(Number(before.next_storage),due);assert.equal(Number(before.due_ms),due);
  assert.equal((await batches()).length,0);assert.equal((await bills()).length,0);
  const processes=await restart();
  for(const fleet of recoveryFleets.filter(f=>!f.owner && !f.topUp)) fleet.owner=await invite(fleet,'recover_'+randomUUID().slice(0,8),'OWNER');
  assert.deepEqual(await schedule(),before);
  await at(due-60000);
  assert.deepEqual(await schedule(),before);
  assert.equal((await batches()).length,0);assert.equal((await bills()).length,0);
  await at(due);
  // Only the background scheduler may process the deadline. GET /me also settles the company.
  const timeout=Date.now()+20000;
  while((await schedule()).stored_data===0 && Date.now()<timeout) await delay(200);
  const first=await schedule();
  assert.equal(first.stored_data,5);assert.equal(Number(first.next_storage),due+hour);assert.equal(Number(first.due_ms),due+hour);
  assert.deepEqual((await batches()).map(b=>[Number(b.game_ms),b.amount]),[[due,5]]);
  const scheduledBills=await bills();
  assert.equal(scheduledBills.length,1);assert.equal(Number(scheduledBills[0].amount),-4);
  assert.ok(scheduledBills[0].idempotency_key.endsWith(':'+due));
  assert.deepEqual(await recover(storageStart),started);
  const w=await wave();assert.equal(w.storedData,5);assert.equal(w.online,true);assert.equal(w.debt,0);
  assert.deepEqual(await request('/wave1/replacement-storage',cmd,owner),r);
  await wave();
  assert.deepEqual((await batches()).map(b=>[Number(b.game_ms),b.amount]),[[due,5]]);
  const invoices=await bills();assert.equal(invoices.length,1);assert.equal(Number(invoices[0].amount),-4);
  assert.ok(invoices[0].idempotency_key.endsWith(':'+due));
  console.log(`PASS AT-63 storage restart: +30 min PID ${processes.before} -> ${processes.after}; original deadlines retained; +59 min zero batches and bills; +60 min scheduler posted 5 units and one 4-credit bill without a player request; replay did not duplicate either`);
  console.log('PASS AT-63 cold start: offline purchase, no production or upkeep for 130 min, GPU_REQUIRED before GPU start; 75 min GPU only with independent billing and no storage activity; storage +59 min zero, +60 min one batch of 5 and one charge of 4; start and purchase replay stable');
  // Two consecutive deadlines pass with no worker attached to this restored database.
  await at(since+90*60000);
  const prior=[];
  for(const fleet of fleets) {
    const timeout=Date.now()+20000;
    let state=await shortageState(db,fleet);
    while(!state.w.stored_data && Date.now()<timeout) {await delay(200);state=await shortageState(db,fleet);}
    assert.equal(Number(state.w.credits),fleet.freeAtStop);assert.equal(Number(state.w.reserved_credits),0);
    assert.equal(state.w.debt,0);assert.equal(state.w.auction_case,null);assert.equal(state.w.stored_data,5);
    assert.ok(state.w.online && state.nodes.every(n=>n.running_since!==null));
    prior.push(state);
  }
  const downtime=await restart(async()=>{
    await at(since+185*60000);
    assert.deepEqual(await schedule(),first);
    assert.equal((await batches()).length,1);assert.equal((await bills()).length,1);
    for(const [i,fleet] of fleets.entries()) assert.deepEqual(await shortageState(db,fleet),prior[i]);
  });
  async function checkCycles(count) {
    const deadline=Date.now()+20000;
    let current=await schedule();
    while(current.stored_data<count*5 && Date.now()<deadline) {
      await delay(200);
      current=await schedule();
    }
    assert.equal(current.stored_data,count*5);assert.equal(current.online,true);
    assert.equal(Number(current.next_storage),since+(count+1)*hour);
    assert.equal(Number(current.due_ms),Number(current.next_storage));
    const expected=Array.from({length:count},(_,i)=>since+(i+1)*hour);
    const production=(await batches()).sort((a,b)=>Number(a.game_ms)-Number(b.game_ms));
    assert.deepEqual(production.map(b=>[Number(b.game_ms),b.amount]),expected.map(t=>[t,5]));
    const charges=(await bills()).map(b=>[Number(b.idempotency_key.split(':').at(-1)),Number(b.amount)]).sort((a,b)=>a[0]-b[0]);
    assert.deepEqual(charges,expected.map(t=>[t,-4]));
  }
  await checkCycles(3);
  const defaults=[];
  for(const fleet of recoveryFleets.filter(f=>f.topUp)) fleet.owner=await invite(fleet,'recover_'+randomUUID().slice(0,8),'OWNER');
  for(const fleet of fleets) defaults.push(await checkOutageDefault(db,fleet));
  await restart();
  await delay(2500); // Let the new scheduler poll again before checking for duplicate entries.
  for(const [i,fleet] of fleets.entries()) assert.deepEqual(await shortageState(db,fleet),defaults[i]);
  await checkCycles(3);
  for(const fleet of recoveryFleets) {
    await checkOutageDefault(db,fleet);
    await checkOutageRecovery(db,request,fleet);
    fleet.forecast=await fundFirstBills(db,request,fleet);
  }
  await at(since+220*60000);
  for(const fleet of recoveryFleets) await checkFirstBill(db,request,fleet,220);
  await at(since+4*hour);
  await checkCycles(4);
  for(const fleet of recoveryFleets) await checkFirstBill(db,request,fleet,240);
  for(const [i,fleet] of fleets.entries()) {
    const result=await checkOutageDefault(db,fleet);
    assert.deepEqual(result,defaults[i]);
    console.log(`PASS AT-63 outage default: free=${fleet.freeAtStop}, stop=+${fleet.freeAtStop===6?120:160}, stock=${result.w.stored_data}, debt=${result.w.debt}, cash=${result.w.credits}, single case=${result.w.auction_case} and original deadline/entries preserved after restart at +185 and settlement to +240`);
  }
  const funded=recoveryFleets.filter(f=>f.shortBy===0);
  await checkUnfundedGpuBill(db,request,funded,at,since);
  await checkStoppedStorageBill(db,request,funded,at,since);
  await checkRecoveryAfter300(db,request,funded,at,since);
  console.log(`PASS AT-63 storage outage: stopped PID ${downtime.before} at +90, resumed PID ${downtime.after} at +185; missed cycles +120/+180 posted once without a player request; second restart preserved 15 units and 3 bills; +240 yielded 20 units and 4 bills of 4`);
}

async function checkAcceptance({db,request,company,invite,origin,browserRun,restart}) {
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
  // Use the same players for a second sale. The ordinary unpaid invoice stops both nodes.
  await db.query('UPDATE corporations SET credits=0 WHERE id=$1',[seller.id]);
  await db.query("UPDATE wave1_clock SET epoch=epoch-interval '1 hour'");
  const stopped=await view(owner);
  assert.ok(stopped.debt>0);assert.equal(stopped.online,false);
  assert.equal(stopped.recovery.nodes.find(n=>n.id===gpu.id).on,false);
  await db.query('UPDATE corporations SET credits=1800 WHERE id=$1',[seller.id]);
  await request('/wave1/recovery',{action:'pay',requestId:randomUUID()},owner);
  const stock=(await view(owner)).sales.nodes.find(n=>n.node===r.node);
  const again=await sale(owner,{action:'create',companyId:seller.id,node:r.node,buyerName:buyer.name,
    price:stock.price,units:stock.units,requestId:randomUUID()});
  const nextSale={companyId:buyer.id,proposalId:again.id};
  const q=await sale(recipient,{...nextSale,action:'preview'});
  await sale(recipient,{...nextSale,action:'accept',price:q.price,units:q.units,debt:q.debt,requestId:randomUUID()});
  await checkColdStart({db,request,origin,browserRun,owner,seller,sale:again.id,gpu,restart,company,invite});
}

export async function checkSaleProposals({db,request,company,invite,origin,browserRun,restart}) {
  await checkAcceptance({db,request,company,invite,origin,browserRun,restart});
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
