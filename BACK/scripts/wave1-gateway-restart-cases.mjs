import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import pg from 'pg';

const hour=3600000;

// Whole credits billed strictly before the first sale, including each node's carried fraction.
function reserveUntil(meters,saleAt,fees) {
  let total=0;
  for(const meter of meters) {
    const due=Number(meter.due_ms);
    const periods=Math.ceil((saleAt-due)/hour);
    if(periods<=0) continue;
    const last=due+(periods-1)*hour;
    total+=Math.floor((Number(meter.accrued)+(last-Number(meter.running_since))*fees[meter.kind])/hour);
  }
  return total;
}

async function skipGatewaySale({db,id,checkpoint,snapshot,jump,launched,planned,baseline,fees}) {
  const forecast=checkpoint.recovery;
  assert.equal(forecast.missing,'39');
  assert.equal(forecast.saleAt,planned);
  const {at,node}=forecast.problem;
  assert.equal(forecast.storageForecast.disconnectAt,at);
  const meter=forecast.nodes.find(n=>n.id===node);
  assert.ok(meter.on&&at<planned);
  await jump(at-10000);
  const before=await snapshot();
  assert.ok(before.recovery.now<at&&before.online&&before.recovery.nodes.every(n=>n.on));
  assert.equal(Number(before.debt),0);
  await jump(at);
  const stopped=await snapshot();
  assert.ok(!stopped.online&&stopped.recovery.nodes.every(n=>!n.on));
  assert.equal(Number(stopped.auction.due)-7*24*hour,at);
  assert.equal(stopped.auction.state,'awaiting');
  assert.equal(Number(stopped.debt),fees[meter.kind]);
  assert.ok(Number(stopped.credits)<fees[meter.kind]);
  await jump(planned+100);
  const end=await snapshot();
  assert.ok(!end.online&&end.recovery.nodes.every(n=>!n.on));
  assert.equal(end.storedData,stopped.storedData);
  assert.ok(end.storedData<60);
  const {rows}=await db.query(`SELECT type,amount::int AS amount,balance_after::int AS balance,idempotency_key
    FROM economy_transactions WHERE corporation_id=$1 AND NOT(id=ANY($2::uuid[]))`,[id,baseline]);
  assert.deepEqual(rows.filter(r=>r.type==='GATEWAY_SALE').map(r=>r.amount).sort((a,b)=>a-b),[5,115]);
  assert.equal(rows.filter(r=>r.type==='STORAGE_INCOME').length,0);
  assert.deepEqual(rows.filter(r=>r.type==='UPKEEP_REPAYMENT').map(r=>r.amount),[-6]);
  const missed=rows.filter(r=>r.type==='UPKEEP_DEBT').sort((a,b)=>Number(a.idempotency_key.split(':').at(-1))-Number(b.idempotency_key.split(':').at(-1)));
  assert.equal(missed[0].idempotency_key,`wave1:${node}:UPKEEP_DEBT:${at}`);
  assert.equal(missed[0].balance,Number(stopped.credits));
  assert.equal(1+rows.reduce((sum,r)=>sum+r.amount,0),Number(end.credits));
  console.log(`PASS gateway restart auto-shortfall: fifth-hour cash=${checkpoint.credits} stock=${checkpoint.storedData} buffer=${checkpoint.externalData} missing=39; forecast=actual=${at} elapsedMs=${at-launched} kind=${meter.kind} invoice=${fees[meter.kind]} cash=${stopped.credits} initialDebt=${stopped.debt} stock=${stopped.storedData}; h13 cash=${end.credits} debt=${end.debt} stock=${end.storedData} income=0 missedBills=${missed.length}, all three off`);
  return end;
}

async function sellAtSupportDeadline({db,id,baseline,forecast,support,snapshot,jump,recover}) {
  const {at,node}=forecast.problem;
  assert.equal(node,support.id);
  assert.equal(forecast.storageForecast.disconnectAt,at);
  assert.ok(at<forecast.saleAt);
  await jump(at-30000);
  const before=await snapshot();
  assert.ok(before.recovery.now<at&&before.online&&before.recovery.nodes.every(n=>n.on));
  assert.equal(before.recovery.missing,'1');
  // The HTTP server runs in this test process. Pin only its game-clock read
  // during the sale, so network latency cannot turn an exact tie into a late sale.
  const clockRead='SELECT floor(extract(epoch FROM (clock_timestamp()-epoch))*1000)::bigint AS ms FROM wave1_clock';
  const original=pg.Client.prototype.query;
  let clockReads=0, sale;
  try {
    pg.Client.prototype.query=function(sql,...args) {
      if(sql===clockRead) {
        clockReads++;
        return original.call(this,'SELECT $1::bigint AS ms',[at]);
      }
      return original.call(this,sql,...args);
    };
    sale=await recover('sell',{amount:1});
  } finally {
    pg.Client.prototype.query=original;
  }
  assert.ok(clockReads>0);
  assert.deepEqual([sale.action,sale.credits,sale.debt,sale.online,sale.auctionState],['sell','2',2,false,'awaiting']);
  await jump(forecast.saleAt+100);
  const end=await snapshot();
  assert.equal(Number(end.auction.due)-7*24*hour,at);
  assert.deepEqual([end.online,end.recovery.nodes.every(n=>!n.on),end.credits,end.debt,end.storedData],
    [false,true,'2',2,60]);
  const {rows}=await db.query(`SELECT type,amount::int AS amount,balance_after::int AS balance,idempotency_key,xmin::text AS tx
    FROM economy_transactions WHERE corporation_id=$1 AND NOT(id=ANY($2::uuid[]))`,[id,baseline]);
  const gateway=rows.filter(r=>r.type==='GATEWAY_SALE').sort((a,b)=>a.amount-b.amount);
  assert.deepEqual(gateway.map(r=>r.amount),[1,12]);
  const unpaid=rows.filter(r=>r.type==='UPKEEP_DEBT');
  assert.equal(unpaid.length,1);
  assert.equal(unpaid[0].idempotency_key,`wave1:${node}:UPKEEP_DEBT:${at}`);
  assert.equal(unpaid[0].tx,gateway[0].tx);
  assert.deepEqual([unpaid[0].balance,gateway[0].balance],[1,2]);
  assert.equal(rows.filter(r=>r.type==='STORAGE_INCOME').length,0);
  console.log(`PASS gateway exact tie: forecast=actual=${at}; same transaction: support bill 2 with 1 free -> debt 2/off, gateway sale +1 -> cash 2; planned sale ${forecast.saleAt} (+${forecast.saleAt-at} ms), income=0, stock 60, three off`);
  return end;
}

async function restartWithStoredData({db,id,start,fees,snapshot,jump,recover,shortByOne=false,initialStock=45,lateTopUp=false,exactTie=false,afterTie=false}) {
  const atThreshold=initialStock===60;
  const hoursToSale=atThreshold?1:4;
  assert.deepEqual([start.mode,start.credits,start.debt,start.storedData,start.online,start.autoSell],
    ['auto',atThreshold&&!afterTie?'1':'2',atThreshold?2:6,initialStock,false,atThreshold]);
  assert.ok(start.recovery.nodes.every(n=>!n.on));
  const baseline=(await db.query('SELECT id FROM economy_transactions WHERE corporation_id=$1',[id])).rows.map(r=>r.id);
  assert.equal(start.recovery.saleAt-start.recovery.now,hoursToSale*hour);
  const support=start.recovery.nodes.find(n=>n.kind==='support');
  const reserve=support.withSupport.required;
  assert.ok(Number.isInteger(reserve)&&reserve>=0);
  const debtUnits=start.debt-Number(start.credits);
  const total=debtUnits+reserve-(shortByOne||lateTopUp||exactTie?1:0);
  const available=total-debtUnits;
  assert.ok(start.externalData>=total);
  if(afterTie) {
    await recover('pay');
    const cleared=await snapshot();
    assert.deepEqual([cleared.credits,cleared.debt,cleared.auction.state,cleared.online,cleared.storedData],['0',0,'none',false,60]);
  }
  await recover('sell',{amount:total});
  if(!afterTie) await recover('pay');
  const paid=await snapshot();
  assert.deepEqual([Number(paid.credits),paid.debt,paid.storedData,paid.online,paid.auction.state],
    [available,0,initialStock,false,'none']);
  for(const kind of ['gpu','storage','support']) await recover('start',{node:start.recovery.nodes.find(n=>n.kind===kind).id});
  const running=await snapshot();
  const forecast=running.recovery;
  const {rows:[corp]}=await db.query('SELECT next_storage FROM wave1_companies WHERE corporation_id=$1',[id]);
  const launched=Number(corp.next_storage)-hour;
  const {rows:meters}=await db.query('SELECT kind,due_ms,running_since,accrued FROM wave1_meter WHERE corporation_id=$1',[id]);
  assert.equal(forecast.saleAt,launched+hoursToSale*hour);
  assert.equal(forecast.required,reserveUntil(meters,forecast.saleAt,fees));
  if(exactTie) {
    assert.deepEqual([total,available,reserve,forecast.required,forecast.missing],[12,11,12,12,'1']);
    return sellAtSupportDeadline({db,id,baseline,forecast,support,snapshot,jump,recover});
  }
  if(shortByOne) {
    assert.equal(total,atThreshold?12:50);
    assert.deepEqual([available,forecast.required,forecast.missing],[reserve-1,reserve,'1']);
    const {at,node}=forecast.problem;
    assert.equal(forecast.storageForecast.disconnectAt,at);
    assert.ok(at<forecast.saleAt);
    const meter=forecast.nodes.find(n=>n.id===node);
    await jump(at-10000);
    const before=await snapshot();
    assert.ok(before.recovery.now<at&&before.online&&before.recovery.nodes.every(n=>n.on));
    assert.equal(before.debt,0);
    await jump(at);
    const stopped=await snapshot();
    assert.equal(stopped.auction.state,'awaiting');
    assert.equal(Number(stopped.auction.due)-7*24*hour,at);
    assert.ok(!stopped.online&&stopped.recovery.nodes.every(n=>!n.on));
    assert.equal(Number(stopped.debt),fees[meter.kind]);
    assert.equal(Number(stopped.credits)+1,Number(stopped.debt));
    await jump(forecast.saleAt+100);
    const end=await snapshot();
    assert.ok(!end.online&&end.recovery.nodes.every(n=>!n.on));
    assert.equal(end.storedData,stopped.storedData);
    const {rows}=await db.query(`SELECT type,amount::int AS amount,balance_after::int AS balance,idempotency_key
      FROM economy_transactions WHERE corporation_id=$1 AND NOT(id=ANY($2::uuid[]))`,[id,baseline]);
    const amounts=type=>rows.filter(r=>r.type===type).map(r=>r.amount);
    assert.deepEqual(amounts('GATEWAY_SALE'),[total]);
    assert.deepEqual(amounts('UPKEEP_REPAYMENT'),[-start.debt]);
    assert.deepEqual(amounts('STORAGE_INCOME'),[]);
    const firstMissed=rows.filter(r=>r.type==='UPKEEP_DEBT').sort((a,b)=>
      Number(a.idempotency_key.split(':').at(-1))-Number(b.idempotency_key.split(':').at(-1)))[0];
    assert.equal(firstMissed.idempotency_key,`wave1:${node}:UPKEEP_DEBT:${at}`);
    assert.equal(firstMissed.balance,Number(stopped.credits));
    assert.equal(Number(start.credits)+rows.reduce((sum,r)=>sum+r.amount,0),Number(end.credits));
    console.log(`PASS gateway repeat ${total}: reserve=${forecast.required} cash=${available} missing=${forecast.missing}; forecast=actual=${at} elapsedMs=${at-launched} beforeSaleMs=${forecast.saleAt-at} kind=${meter.kind} invoice=${stopped.debt} cashAtBill=${firstMissed.balance} stored=${stopped.storedData}; h${hoursToSale} cash=${end.credits} stock=${end.storedData} debt=${end.debt} income=0, all three off`);
    return end;
  }
  let checkedTopUp;
  if(lateTopUp) {
    assert.deepEqual([total,available,reserve,forecast.required,forecast.missing],[12,11,12,12,'1']);
    const {at,node}=forecast.problem;
    assert.equal(node,support.id);
    assert.equal(forecast.storageForecast.disconnectAt,at);
    assert.ok(at<forecast.saleAt);
    await jump(at-2000);
    const before=await snapshot();
    assert.ok(before.recovery.now<at);
    assert.equal(before.recovery.missing,'1');
    assert.deepEqual(before.recovery.problem,{at,node});
    await recover('sell',{amount:1});
    const after=await snapshot();
    const updated=after.recovery;
    assert.ok(updated.now<at&&after.online&&updated.nodes.every(n=>n.on));
    assert.deepEqual([updated.missing,updated.problem,updated.saleAt],['0',null,forecast.saleAt]);
    assert.ok(updated.storageForecast.disconnectAt===null||updated.storageForecast.disconnectAt>forecast.saleAt);
    assert.equal(Number(after.credits),Number(before.credits)+1);
    assert.deepEqual([after.debt,after.storedData],[0,60]);
    checkedTopUp={at,node,remainingMs:at-updated.now,before:before.credits,after:after.credits};
  } else {
    assert.deepEqual([forecast.required,forecast.missing],[reserve,'0']);
  }
  for(let h=1;h<=hoursToSale;h++) {
    await jump(launched+h*hour);
    const state=await snapshot();
    assert.deepEqual([state.debt,state.online,state.recovery.nodes.every(n=>n.on),state.storedData],
      [0,true,true,h===hoursToSale?55:initialStock+h*5]);
  }
  const end=await snapshot();
  const {rows}=await db.query(`SELECT t.type,t.amount::int AS amount,t.balance_after::int AS balance,t.idempotency_key,m.kind
    FROM economy_transactions t LEFT JOIN wave1_meter m ON m.node_id=t.entity_id
    WHERE t.corporation_id=$1 AND NOT(t.id=ANY($2::uuid[]))`,[id,baseline]);
  assert.ok(rows.every(r=>['GATEWAY_SALE','UPKEEP_REPAYMENT','NODE_UPKEEP','STORAGE_INCOME'].includes(r.type)));
  const byType=type=>rows.filter(r=>r.type===type);
  assert.deepEqual(byType('GATEWAY_SALE').map(r=>r.amount).sort((a,b)=>a-b),lateTopUp?[1,total]:[total]);
  assert.deepEqual(byType('UPKEEP_REPAYMENT').map(r=>r.amount),[-start.debt]);
  const sales=byType('STORAGE_INCOME');
  assert.equal(sales.length,1);
  assert.ok(sales[0].idempotency_key.endsWith(':'+forecast.saleAt));
  assert.deepEqual([sales[0].amount,sales[0].balance],[45,45]);
  const bills=byType('NODE_UPKEEP').filter(r=>Number(r.idempotency_key.split(':').at(-1))<forecast.saleAt);
  const actual=-bills.reduce((sum,r)=>sum+r.amount,0);
  assert.equal(actual,reserve);
  assert.equal(Number(start.credits)+rows.reduce((sum,r)=>sum+r.amount,0),Number(end.credits));
  const costs=meters.map(m=>m.kind+'='+(-bills.filter(r=>r.kind===m.kind).reduce((sum,r)=>sum+r.amount,0))).join(' ');
  if(checkedTopUp) {
    const {at,node,remainingMs,before,after}=checkedTopUp;
    const supportBills=bills.filter(b=>b.idempotency_key===`wave1:${node}:NODE_UPKEEP:${at}`);
    assert.deepEqual(supportBills.map(b=>[b.amount,b.balance]),[[-2,0]]);
    console.log(`PASS gateway late top-up: sold=12+1, missing=1->0 cash=${before}->${after} confirmed ${remainingMs} ms before bill, support paid=2 at ${at}, balance after bill=0; sale forecast=actual=${forecast.saleAt}, ${forecast.saleAt-at} ms after bill; upkeep=${actual} income=45 end cash=${end.credits} stock=55 debt=0; all three on`);
    return;
  }
  const scenario=afterTie?'post-tie recovery':atThreshold?'threshold recovery':'repeat recovery';
  console.log(`PASS gateway ${scenario}: gateway=${start.externalData}, sold=${total}, debt top-up=${debtUnits}, forecast reserve=actual upkeep=${actual} (${costs}), planned and actual sale at ${forecast.saleAt} (+${hoursToSale}h), income=45, free at receipt=45, end cash=${end.credits}, stock=55, debt=0; all three on`);
}

export async function checkGatewayRestart({db,view,jump,request,owner,id,start,fees,route}) {
  const recover=(action,fields={})=>request('/wave1/recovery',{action,requestId:randomUUID(),...fields},owner);
  const auto=route!=='manual';
  const mode=value=>request('/wave1/storage-mode',{mode:value},owner);
  const snapshot=()=>view(owner);
  assert.deepEqual([start.credits,start.debt,start.storedData,start.online,start.mode],['1',6,0,false,'monetize']);
  assert.ok(start.recovery.nodes.every(n=>!n.on));
  assert.equal(start.recovery.saleAt,null);
  assert.ok(start.recovery.reason.includes('выручка не ожидается'));
  const baseline=(await db.query('SELECT id FROM economy_transactions WHERE corporation_id=$1',[id])).rows.map(r=>r.id);
  const debtUnits=start.debt-Number(start.credits);
  await recover('sell',{amount:debtUnits});
  const ready=await snapshot();
  assert.deepEqual([ready.credits,ready.debt,ready.externalData],['6',6,start.externalData-debtUnits]);
  await recover('pay');
  const paid=await snapshot();
  assert.deepEqual([paid.credits,paid.debt,paid.auction.state,paid.online],['0',0,'none',false]);
  await mode(auto?'auto':'accumulate');
  for(const kind of ['gpu','storage','support']) await recover('start',{node:start.recovery.nodes.find(n=>n.kind===kind).id});
  const running=await snapshot();
  assert.deepEqual([running.credits,running.debt,running.online],['0',0,true]);
  assert.ok(running.recovery.nodes.every(n=>n.on));
  const {rows:meters}=await db.query('SELECT kind,due_ms,running_since,accrued FROM wave1_meter WHERE corporation_id=$1',[id]);
  const {rows:[corp]}=await db.query('SELECT next_storage FROM wave1_companies WHERE corporation_id=$1',[id]);
  const firstCycle=Number(corp.next_storage), launched=firstCycle-hour;
  // Manual sale is scheduled after one production cycle and the owner's mode change.
  const switchAt=firstCycle+30000;
  const planned=auto?firstCycle+12*hour:switchAt+hour;
  const reserve=reserveUntil(meters,planned,fees);
  if(auto) {
    assert.equal(running.recovery.saleAt,planned);
    assert.equal(running.recovery.required,reserve);
    assert.equal(Number(running.recovery.missing),reserve);
  } else assert.equal(running.recovery.saleAt,null);
  const first=Math.min(reserve,running.externalData), second=reserve-first;
  await recover('sell',{amount:first});
  let checkpoint=await snapshot();
  assert.equal(Number(checkpoint.credits),first);
  let requiredAtSwitch=null, predicted;
  if(auto) {
    assert.ok(second>0);
    await jump(firstCycle+4*hour+100);
    checkpoint=await snapshot();
    assert.ok(checkpoint.online&&checkpoint.externalData>=second);
    assert.equal(checkpoint.recovery.missing,String(second));
    const exactTie=route==='auto-tie'||route==='auto-matrix';
    const repeatStop=route==='auto-50'||route==='auto-12'||route==='auto-topup'||exactTie;
    if(route==='auto-shortfall'||repeatStop) {
      const stopped=await skipGatewaySale({db,id,checkpoint,snapshot,jump,launched,planned,baseline,fees});
      const repeatedStop=await restartWithStoredData({db,id,start:stopped,fees,snapshot,jump,recover,shortByOne:repeatStop});
      if(repeatStop) {
        const tieState=await restartWithStoredData({db,id,start:repeatedStop,fees,snapshot,jump,recover,initialStock:60,
          shortByOne:route==='auto-12',lateTopUp:route==='auto-topup',exactTie});
        if(route==='auto-matrix') {
          const {checkRecoveryMatrix}=await import('./wave1-recovery-matrix.mjs');
          await checkRecoveryMatrix(db,id,tieState,fees);
        }
        if(exactTie) await restartWithStoredData({db,id,start:tieState,fees,snapshot,jump,recover,initialStock:60,afterTie:true});
      }
      return;
    }
    await recover('sell',{amount:second});
    predicted=(await snapshot()).recovery;
  } else {
    assert.equal(second,0);
    await jump(switchAt);
    checkpoint=await snapshot();
    assert.deepEqual([checkpoint.online,checkpoint.storedData,checkpoint.debt],[true,5,0]);
    await mode('monetize');
    predicted=(await snapshot()).recovery;
    assert.equal(reserveUntil(meters,predicted.saleAt,fees),reserve);
    requiredAtSwitch=predicted.required;
    assert.equal(requiredAtSwitch,Number(checkpoint.credits));
  }
  assert.equal(predicted.missing,'0');
  if(auto) assert.equal(predicted.saleAt,planned);
  await jump(predicted.saleAt-10000);
  const before=await snapshot();
  assert.ok(before.recovery.now<predicted.saleAt);
  assert.equal(before.recovery.saleAt,predicted.saleAt);
  assert.equal(before.debt,0);
  assert.equal(before.storedData,auto?60:5);
  await jump(predicted.saleAt);
  const end=await snapshot();
  assert.ok(end.online&&end.recovery.nodes.every(n=>n.on));
  assert.equal(end.debt,0);
  assert.equal(end.storedData,before.storedData-5);
  const {rows}=await db.query(`SELECT type,amount::int AS amount,balance_after::int AS balance,idempotency_key
    FROM economy_transactions WHERE corporation_id=$1 AND NOT(id=ANY($2::uuid[]))`,[id,baseline]);
  assert.ok(rows.every(r=>['GATEWAY_SALE','UPKEEP_REPAYMENT','NODE_UPKEEP','STORAGE_INCOME'].includes(r.type)));
  const sales=rows.filter(r=>r.type==='STORAGE_INCOME');
  assert.equal(sales.length,1);
  assert.ok(sales[0].idempotency_key.endsWith(':'+predicted.saleAt));
  assert.deepEqual([sales[0].amount,sales[0].balance],[45,45]);
  const payments=rows.filter(r=>r.type==='NODE_UPKEEP');
  const actual=-payments.filter(r=>Number(r.idempotency_key.split(':').at(-1))<predicted.saleAt).reduce((sum,r)=>sum+r.amount,0);
  assert.equal(actual,reserve);
  assert.deepEqual(rows.filter(r=>r.type==='UPKEEP_REPAYMENT').map(r=>r.amount),[-6]);
  const sold=rows.filter(r=>r.type==='GATEWAY_SALE').reduce((sum,r)=>sum+r.amount,0);
  assert.equal(sold,debtUnits+reserve);
  assert.equal(Number(start.credits)+rows.reduce((sum,r)=>sum+r.amount,0),Number(end.credits));
  console.log(`PASS gateway restart ${route}: original gateway=${start.externalData}, debt sale=${debtUnits}, startup reserve=${reserve}, gateway tranches=${first}+${second}, total sold=${sold}, at switch required=${requiredAtSwitch}, actual upkeep before revenue=${actual}, sale after ${predicted.saleAt-launched} ms, forecast=actual=${predicted.saleAt}, income=45, free at receipt=45, end cash=${end.credits}, storage=${end.storedData}, debt=0; all three on`);
}
