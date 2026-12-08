import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {settle} from '../src/wave1.mjs';

const hour=3600000;
const clockRead='SELECT floor(extract(epoch FROM (clock_timestamp()-epoch))*1000)::bigint AS ms FROM wave1_clock';

// Run the installed settlement code and PostgreSQL writes. Savepoints isolate alternatives
// and the explicit game clock makes bill ordering reproducible without network jitter.
export async function checkRecoveryMatrix(db,id,start,fees) {
  const c=await db.connect();
  const t=start.recovery.now, endAt=t+hour;
  let now=t, tested=0, timed=0;
  const client={query:(sql,...args)=>sql===clockRead?c.query('SELECT $1::bigint AS ms',[now]):c.query(sql,...args)};
  try {
    assert.match((await c.query('SELECT current_database() AS db')).rows[0].db,/^qa_recovery_[0-9a-f]{12}$/);
    await c.query('BEGIN');
    const actorId=(await c.query('SELECT DISTINCT actor FROM wave1_recovery_receipts WHERE corporation_id=$1',[id])).rows;
    assert.equal(actorId.length,1);
    const opts={actorId:actorId[0].actor,fail:(status,code)=>{throw Object.assign(new Error(code),{status,code});}};
    const state=()=>settle(client,id,opts);
    const act=async(action,fields={},requestId=randomUUID())=>{
      const receipt=await settle(client,id,{...opts,recovery:{action,requestId,...fields}});
      return JSON.parse(JSON.stringify(receipt)); // Compare the JSON representation used by the API.
    };
    const fresh=await state();
    assert.deepEqual([fresh.credits,fresh.debt,fresh.storedData,fresh.externalData,fresh.mode],['2',2,60,107,'auto']);
    const nodes=Object.fromEntries(fresh.recovery.nodes.map(n=>[n.kind,n.id]));
    const all=['gpu','storage','support'];
    for(const kind of all) await assert.rejects(act('start',{node:nodes[kind]}),{code:'START_UNAVAILABLE'});
    const payId=randomUUID();
    assert.deepEqual(await act('pay',{},payId),await act('pay',{},payId));
    await assert.rejects(act('pay'),{code:'DEBT_PAYMENT'});
    const base=await state();
    assert.deepEqual([base.debt,base.credits,base.storedData],[0,'0',60]);
    for(const n of [-1,0,1.5,108]) await assert.rejects(act('sell',{amount:n}),{code:'GATEWAY_STOCK'});
    const originals=(await c.query('SELECT id FROM economy_transactions WHERE corporation_id=$1',[id])).rows.map(r=>r.id);
    const ledger=async()=>(await c.query(`SELECT type,entity_id,amount::int AS amount,idempotency_key FROM economy_transactions
      WHERE corporation_id=$1 AND NOT(id=ANY($2::uuid[]))`,[id,originals])).rows;
    await c.query('SAVEPOINT cleared');
    for(const first of all) for(const second of all.filter(k=>k!==first)) {
      const order=[first,second,all.find(k=>k!==first&&k!==second)];
      let gpu=false;
      for(const k of order) {
        if(k!=='gpu'&&!gpu) await assert.rejects(act('start',{node:nodes[k]}),{code:'GPU_REQUIRED'});
        else {await act('start',{node:nodes[k]});gpu=true;}
      }
      const on=(await state()).recovery.nodes.filter(n=>n.on).map(n=>n.kind).sort();
      assert.deepEqual(on,order.slice(order.indexOf('gpu')).sort());
      await c.query('ROLLBACK TO cleared');
    }
    const configs=[[],['gpu'],['gpu','support'],['gpu','storage'],all];
    for(const kinds of configs) {
      const storage=kinds.includes('storage'), full=kinds.length===3;
      for(const mode of storage?['auto','monetize','accumulate']:['auto']) {
        now=t;
        if(mode!=='auto') await settle(client,id,{...opts,newMode:mode});
        for(const k of kinds) await act('start',{node:nodes[k]});
        const initial=await state();
        assert.deepEqual(initial.recovery.nodes.filter(n=>n.on).map(n=>n.kind).sort(),[...kinds].sort());
        const meters=(await c.query('SELECT node_id,kind,due_ms,accrued,running_since FROM wave1_meter WHERE corporation_id=$1',[id])).rows;
        const bills=meters.filter(m=>m.running_since!==null||Number(m.accrued)>=hour).map(m=>({id:m.node_id,kind:m.kind,at:Number(m.due_ms),
          amount:Math.floor((Number(m.accrued)+(m.running_since===null?0:Number(m.due_ms)-Number(m.running_since))*fees[m.kind])/hour)
        })).filter(m=>m.amount>0).sort((a,b)=>a.at-b.at);
        assert.ok(bills.every(b=>b.at>t&&b.at<endAt),'fixture expects distinct billing and storage times');
        const cost=bills.reduce((sum,b)=>sum+b.amount,0);
        const sells=storage&&mode!=='accumulate';
        if(sells) assert.deepEqual([initial.recovery.required,initial.recovery.saleAt],[cost,endAt]);
        await c.query('SAVEPOINT fleet');
        const failures=new Map();
        for(let cash=0;cash<=base.externalData;cash++) {
          now=t;
          if(cash) await act('sell',{amount:cash});
          const forecast=await state();
          let left=cash;
          const missing=bills.find(b=>{if(left<b.amount) return true; left-=b.amount;return false;});
          if(storage) assert.equal(forecast.recovery.storageForecast.disconnectAt!==null&&forecast.recovery.storageForecast.disconnectAt<=endAt,!!missing);
          if(sells) {
            assert.equal(Number(forecast.recovery.missing),Math.max(0,cost-cash));
            assert.equal(forecast.recovery.problem?.at,missing?.at);
          }
          now=endAt;
          const result=await state(), entries=await ledger();
          const income=entries.filter(e=>e.type==='STORAGE_INCOME');
          assert.deepEqual(income.map(e=>e.amount),!missing&&sells?[45]:[]);
          assert.equal(Number(result.credits),entries.reduce((sum,e)=>sum+e.amount,0));
          assert.equal(result.storedData,missing||!storage?60:sells?55:65);
          if(missing) {
            assert.equal(Number(result.auction.due)-7*24*hour,missing.at);
            assert.ok(entries.some(e=>e.idempotency_key===`wave1:${missing.id}:UPKEEP_DEBT:${missing.at}`));
            assert.ok(result.debt>0&&result.recovery.nodes.every(n=>!n.on));
            const group=failures.get(missing.kind)??[];group.push(cash);failures.set(missing.kind,group);
          } else {
            assert.equal(result.debt,0);
            assert.deepEqual(result.recovery.nodes.filter(n=>n.on).map(n=>n.kind).sort(),[...kinds].sort());
            assert.equal(Number(result.credits),cash-cost+(sells?45:0));
          }
          tested++;
          await c.query('ROLLBACK TO fleet');
          if(full&&mode==='auto'&&missing) {
            for(const delta of [-1,0,1]) {
              now=t;
              if(cash) await act('sell',{amount:cash});
              now=missing.at+delta;
              const key=randomUUID();
              const top=await act('sell',{amount:cost-cash},key);
              assert.deepEqual(await act('sell',{amount:cost-cash},key),top);
              const updated=await state();
              assert.equal(updated.online,delta<0);
              if(delta<0) assert.equal(updated.recovery.missing,'0');
              now=endAt;
              const out=await state(), log=await ledger();
              assert.deepEqual(log.filter(e=>e.type==='STORAGE_INCOME').map(e=>e.amount),delta<0?[45]:[]);
              assert.equal(log.filter(e=>e.type==='GATEWAY_SALE').reduce((s,e)=>s+e.amount,0),cost);
              assert.equal(out.storedData,delta<0?55:60);
              assert.equal(out.debt===0,delta<0);
              timed++;
              await c.query('ROLLBACK TO fleet');
            }
          }
        }
        console.log(`PASS matrix fleet=${kinds.join('+')||'none'} mode=${mode} cost=${cost} bills=${bills.map(b=>b.kind+'='+b.amount+'@'+(b.at-t)).join(',')} failures=${JSON.stringify(Object.fromEntries(failures))} salesAtThreshold=${sells?45:0}`);
        await c.query('RELEASE SAVEPOINT fleet');
        await c.query('ROLLBACK TO cleared');
      }
    }
    assert.equal(tested,9*(base.externalData+1));
    console.log(`PASS recovery matrix complete: ${tested} funding/fleet/mode cases, ${timed} timed top-ups with identical request replay, six start orders, paid and unpaid debt checks, buffer bounds; available=${base.externalData}`);
  } finally {
    try {await c.query('ROLLBACK');} finally {c.release();}
  }
}
