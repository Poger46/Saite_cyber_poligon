import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';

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

export async function checkGatewayRestart({db,view,jump,request,owner,id,start,fees,route}) {
  const recover=(action,fields={})=>request('/wave1/recovery',{action,requestId:randomUUID(),...fields},owner);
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
  await mode(route==='auto'?'auto':'accumulate');
  for(const kind of ['gpu','storage','support']) await recover('start',{node:start.recovery.nodes.find(n=>n.kind===kind).id});
  const running=await snapshot();
  assert.deepEqual([running.credits,running.debt,running.online],['0',0,true]);
  assert.ok(running.recovery.nodes.every(n=>n.on));
  const {rows:meters}=await db.query('SELECT kind,due_ms,running_since,accrued FROM wave1_meter WHERE corporation_id=$1',[id]);
  const {rows:[corp]}=await db.query('SELECT next_storage FROM wave1_companies WHERE corporation_id=$1',[id]);
  const firstCycle=Number(corp.next_storage), launched=firstCycle-hour;
  // Manual sale is scheduled after one production cycle and the owner's mode change.
  const switchAt=firstCycle+30000;
  const planned=route==='auto'?firstCycle+12*hour:switchAt+hour;
  const reserve=reserveUntil(meters,planned,fees);
  if(route==='auto') {
    assert.equal(running.recovery.saleAt,planned);
    assert.equal(running.recovery.required,reserve);
    assert.equal(Number(running.recovery.missing),reserve);
  } else assert.equal(running.recovery.saleAt,null);
  const first=Math.min(reserve,running.externalData), second=reserve-first;
  await recover('sell',{amount:first});
  let checkpoint=await snapshot();
  assert.equal(Number(checkpoint.credits),first);
  let requiredAtSwitch=null, predicted;
  if(route==='auto') {
    assert.ok(second>0);
    await jump(firstCycle+4*hour+100);
    checkpoint=await snapshot();
    assert.ok(checkpoint.online&&checkpoint.externalData>=second);
    assert.equal(checkpoint.recovery.missing,String(second));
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
  if(route==='auto') assert.equal(predicted.saleAt,planned);
  await jump(predicted.saleAt-10000);
  const before=await snapshot();
  assert.ok(before.recovery.now<predicted.saleAt);
  assert.equal(before.recovery.saleAt,predicted.saleAt);
  assert.equal(before.debt,0);
  assert.equal(before.storedData,route==='auto'?60:5);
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
