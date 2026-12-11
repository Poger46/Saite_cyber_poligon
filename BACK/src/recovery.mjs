import {memoryDataCost} from './memory-approvals.mjs';
import profile from '../config/mvp-economy-r5.json' with {type:'json'};

export const hour=3600000;
const rate=(kind,level=1)=>profile.servers[kind].M*level;
const running=m=>m.since!==null;

export function storageTerms(level=1) {
  return {level,capacity:profile.servers.storage.K*level,production:profile.data.production_hour,
    upkeep:rate('storage',level)};
}

function fleetPercent(fleet) {
  const extraLevels=fleet.reduce((sum,m)=>sum+(m.level??1)-1,0);
  const {a,b}=profile.formula;
  return 100+Math.round(100*a)*fleet.length+Math.round(100*b)*extraLevels;
}

export function supportPrice(meters) {
  const percent=fleetPercent(meters.filter(m=>m.kind==='support'));
  const {P,purchase_data_base}=profile.servers.support;
  return {price:Math.ceil(P*percent/100),data:Math.ceil(purchase_data_base*percent/100)};
}

export function equipmentUpgradePreview(nodeId,meters) {
  const primary=meters.find(m=>m.id===nodeId);
  if(!primary) return null;
  const {kind}=primary;
  const fleet=meters.filter(m=>m.kind===kind);
  const terms=l=>kind==='storage'?storageTerms(l):{level:l,capacity:profile.servers[kind].K*l,upkeep:rate(kind,l)};
  const level=primary.level??1;
  const {p,q}=profile.formula;
  const factorPercent=fleetPercent(fleet);
  const price=base=>Math.ceil(base*factorPercent/100);
  if(primary.project) return {current:terms(level),next:terms(level+1),...primary.project};
  return {current:terms(level),next:terms(level+1),
    credits:price(profile.servers[kind].A*level**p),data:price(profile.servers[kind].B*level**q)};
}

// Older companies acquire meters at their existing billing anchors on first settlement.
export async function loadMeters(c,row) {
  const {rows}=await c.query(`WITH legacy AS (
    SELECT gpu_id AS node_id,'gpu' AS kind,next_bill AS due FROM wave1_companies WHERE corporation_id=$1 AND gpu_id IS NOT NULL
    UNION ALL SELECT storage_id,'storage',next_bill FROM wave1_companies WHERE corporation_id=$1 AND storage_id IS NOT NULL
    UNION ALL SELECT node_id,'support',next_bill FROM wave1_support WHERE corporation_id=$1
  ), fleet AS (
    SELECT * FROM legacy UNION ALL SELECT m.node_id,m.kind,m.due_ms FROM wave1_meter m
    WHERE m.corporation_id=$1 AND NOT EXISTS(SELECT 1 FROM legacy l WHERE l.node_id=m.node_id)
  ) SELECT l.node_id AS id,l.kind,CASE WHEN m.node_id IS NULL THEN l.due ELSE m.due_ms END AS due,
    CASE WHEN m.node_id IS NULL AND $2 THEN l.due-3600000 ELSE m.running_since END AS since,
    coalesce(m.accrued,0) AS accrued,m.node_id IS NULL AS fresh,coalesce(m.units,0) AS units,m.cycle_ms,coalesce(m.selling,false) AS selling,
    coalesce(m.equipment_level,1) AS level,m.upgrade_project AS project
    FROM fleet l LEFT JOIN wave1_meter m USING(node_id)
    ORDER BY CASE l.kind WHEN 'support' THEN 0 WHEN 'gpu' THEN 1 ELSE 2 END,l.node_id`,[row.corporation_id,row.online]);
  return rows.map(m=>({...m,due:m.due===null?null:Number(m.due),cycle:m.cycle_ms===null?null:Number(m.cycle_ms),since:m.since===null?null:Number(m.since),accrued:Number(m.accrued)}));
}
export async function saveMeters(c,id,meters) {
  for(const m of meters.filter(m=>m.dirty||m.fresh)) {
    await c.query(`INSERT INTO wave1_meter(node_id,corporation_id,kind,due_ms,running_since,accrued,units,cycle_ms,selling)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(node_id) DO UPDATE SET
      due_ms=excluded.due_ms,running_since=excluded.running_since,accrued=excluded.accrued,units=excluded.units,cycle_ms=excluded.cycle_ms,selling=excluded.selling`,
      [m.id,id,m.kind,m.due,m.since,m.accrued,m.units,m.cycle,m.selling]);
    if(m.kind==='support') await c.query('UPDATE wave1_support SET next_bill=$2 WHERE node_id=$1',[m.id,m.due]);
  }
}
function accrue(m,at) {
  if(running(m)) {m.accrued+=Math.max(0,at-m.since)*rate(m.kind,m.level);m.since=at;}
}
export function closingInvoice(m,at) {
  const copy={...m};
  accrue(copy,at);
  return Math.ceil(copy.accrued/hour);
}
export function finishEquipmentUpgrade(m,at) {
  accrue(m,at);
  m.level++;
  m.dirty=true;
}
export function stopMeters(meters,at) {
  for(const m of meters.filter(running)) {accrue(m,at);m.since=null;m.cycle=null;m.dirty=true;}
}
export function startMeter(m,at) {
  if(m.due===null) m.due=at+hour;
  else if(m.due<=at) m.due+=hour*(1+Math.floor((at-m.due)/hour));
  m.since=at;m.dirty=true;
}
export function nextInvoice(meters) {
  return Math.min(...meters.filter(m=>running(m)||m.accrued>=hour).map(m=>m.due));
}
export function invoice(m,at) {
  accrue(m,at);
  const fee=Math.floor(m.accrued/hour);
  m.accrued%=hour;
  m.due+=hour;m.dirty=true;
  return fee;
}
export function upkeepForNextDay(meters,at) {
  const end=at+24*hour;
  let total=0;
  for(const actual of meters) {
    const meter={...actual};
    while(meter.due<=end && (running(meter)||meter.accrued>=hour)) total+=invoice(meter,meter.due);
  }
  return total;
}
export function storageCycle(state,reserved,level=1) {
  const d=profile.data;
  if(state.mode==='auto' && state.stored_data>=d.auto_high) state.auto_sell=true;
  if(state.mode==='auto' && state.stored_data<=d.auto_low) state.auto_sell=false;
  if(state.mode==='accumulate'||(state.mode==='auto'&&!state.auto_sell)) {
    const {capacity,production}=storageTerms(level);
    const units=Math.max(0,Math.min(capacity-reserved-state.stored_data,production));
    state.stored_data+=units;
    if(state.mode==='auto'&&state.stored_data>=d.auto_high) state.auto_sell=true;
    return {units,income:0};
  }
  if(state.stored_data<d.monetize_consumption_hour) return {units:0,income:0};
  state.stored_data-=d.monetize_consumption_hour;
  if(state.mode==='auto'&&state.stored_data<=d.auto_low) state.auto_sell=false;
  return {units:-d.monetize_consumption_hour,income:d.monetize_income_hour};
}

// Project known events on copies of the live counters. A sale precedes a bill at the same instant.
export function storageForecast(row,actual,now,reserved,delivery,obligations,demand=null) {
  const level=actual.find(m=>m.id===row.storage_id)?.level??1;
  const capacity=storageTerms(level).capacity;
  const result={now,until:now+24*hour,fullAt:null,disconnectAt:null,reason:null,offline:null};
  if(row.storage_id && row.stored_data+reserved>=capacity) result.fullAt=now;
  if(!row.storage_id) result.offline='storage_absent';
  else if(row.storage_frozen) result.offline='auction';
  else if(!row.online) result.offline=row.debt?'debt':'stopped';
  if(result.offline) return result;

  const state={...row}, meters=actual.map(m=>({...m}));
  const auxiliary=meters.filter(m=>running(m)&&m.cycle!==null);
  let free=BigInt(row.credits)-BigInt(row.reserved_credits);
  let cycle=Number(row.next_storage), debtIndex=0, lossIndex=0;
  let revenue=0, paidUpkeep=0, paidDebts=0n, unpaid=0n, used=0, stolen=0;
  const requested=(demand?.requests??0)*memoryDataCost;
  const losses=demand?.losses??[];
  function allocateRequests() {
    const units=Math.min(requested-used,Math.floor(state.stored_data/memoryDataCost)*memoryDataCost);
    used+=units;
    state.stored_data-=units;
  }
  function disconnect(at,reason) {
    result.disconnectAt??=at;
    result.reason??=reason;
    stopMeters(meters,at);
    cycle=Infinity;
    delivery=null;
  }
  allocateRequests();
  for(;;) {
    const debt=obligations[debtIndex];
    const next=Math.min(cycle,delivery?.at??Infinity,nextInvoice(meters),losses[lossIndex]?.at??Infinity,
      debt?Number(debt.debt_due):Infinity,...auxiliary.map(m=>m.cycle??Infinity));
    if(next>result.until) {
      if(demand) result.budget={freeAtEnd:String(free),revenue,paidUpkeep,paidDebts:String(paidDebts),
        unpaid:String(unpaid),requested,used,observedLoss:losses.reduce((sum,l)=>sum+l.units,0),stolen};
      return result;
    }
    if(delivery?.at===next) {
      state.stored_data+=delivery.units;
      reserved=0;
      delivery=null;
      if(state.stored_data>=capacity) result.fullAt??=next;
    }
    if(cycle===next) {
      const {income}=storageCycle(state,reserved,level);
      free+=BigInt(income);revenue+=income;
      if(state.stored_data+reserved>=capacity) result.fullAt??=next;
      cycle+=hour;
    }
    for(const m of auxiliary) if(m.cycle===next) {
      const local={stored_data:m.units,auto_sell:m.selling,mode:row.mode};
      const {income}=storageCycle(local,0,m.level);
      free+=BigInt(income);revenue+=income;
      m.units=local.stored_data;m.selling=local.auto_sell;m.cycle+=hour;
    }
    while(debtIndex<obligations.length && Number(obligations[debtIndex].debt_due)===next) {
      const amount=BigInt(obligations[debtIndex++].assumed_debt);
      if(free<amount) {
        if(!demand) return {...result,disconnectAt:next,reason:'lot_debt'};
        unpaid+=amount;
        disconnect(next,'lot_debt');
      } else {
        free-=amount;paidDebts+=amount;
      }
    }
    let missed=false;
    for(const m of meters) if(m.due===next&&(running(m)||m.accrued>=hour)) {
      const charge=invoice(m,next);
      if(free<BigInt(charge)) {
        if(!demand) return {...result,disconnectAt:next,reason:'upkeep'};
        unpaid+=BigInt(charge);missed=true;
      } else {
        free-=BigInt(charge);paidUpkeep+=charge;
      }
    }
    if(missed) disconnect(next,'upkeep');
    if(result.disconnectAt===null) allocateRequests();
    while(losses[lossIndex]?.at===next) {
      const loss=losses[lossIndex++];
      if(result.disconnectAt!==null || next<Number(row.protection_until)) continue;
      const units=Math.min(state.stored_data,loss.units);
      state.stored_data-=units;stolen+=units;
    }
  }
}

export function preview(row,actual,at,reserved,selectedSupport=null) {
  const state={...row}, meters=actual.map(m=>({...m}));
  const free=BigInt(row.credits)-BigInt(row.reserved_credits);
  const afterDebt=free>BigInt(row.debt)?free-BigInt(row.debt):0n;
  const result={now:at,free:free.toString(),afterDebt:afterDebt.toString(),reservedCredits:String(row.reserved_credits),
    nodes:actual.map(m=>({id:m.id,kind:m.kind,on:running(m),due:m.due,units:m.units,primary:m.id===row.storage_id})),
    saleAt:null,required:null,missing:null,problem:null,reason:null,nextGateway:Number(row.next_bill)};
  if(row.storage_frozen||row.storage_status!=='AVAILABLE'){result.reason='Хранилище недоступно';return result;}
  for(const m of meters) if((m.id===row.gpu_id||m.id===row.storage_id||m.id===selectedSupport)&&!running(m)) startMeter(m,at);
  let cycle=row.online?Number(row.next_storage):at+hour;
  result.dayCost=meters.filter(running).reduce((sum,m)=>sum+24*rate(m.kind,m.level),0);
  let cost=0;
  // Stop when a storage state repeats without a sale (full/manual, reserved or empty).
  const seen=new Set();
  for(;;) {
    const next=Math.min(nextInvoice(meters),cycle);
    if(next===cycle) {
      const key=[state.stored_data,state.auto_sell].join('/');
      if(seen.has(key)){result.reason='В текущем режиме выручка не ожидается';return result;}
      seen.add(key);
      if(storageCycle(state,reserved,meters.find(m=>m.id===row.storage_id)?.level).income) {
        result.saleAt=next;result.required=cost;
        result.missing=(BigInt(cost)>afterDebt?BigInt(cost)-afterDebt:0n).toString();
        return result;
      }
      cycle+=hour;
    }
    for(const m of meters.filter(m=>m.due===next&&(running(m)||m.accrued>=hour))) {
      cost+=invoice(m,next);
      if(!result.problem&&BigInt(cost)>afterDebt) result.problem={at:next,node:m.id};
    }
  }
}
