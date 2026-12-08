import test from 'node:test';
import assert from 'node:assert/strict';
import {storageForecast,hour} from '../src/recovery.mjs';

const row={online:true,storage_id:'s',mode:'accumulate',stored_data:85,auto_sell:false,next_storage:hour,
  credits:'1000',reserved_credits:'0'};
const meters=['gpu','storage'].map(kind=>({kind,since:0,due:hour,accrued:0,cycle:null}));

test('auto sale at a billing deadline funds upkeep and leaves capacity',()=>{
  const forecast=storageForecast({...row,credits:'0',mode:'auto'},meters,0,0,null,[]);
  assert.equal(forecast.fullAt,null);
  assert.equal(forecast.disconnectAt,null);
  assert.equal(forecast.until,24*hour);
});

test('staggered partial invoice consumes only free treasury and carries fractional service',()=>{
  const gpu={...meters[0],due:hour/4,accrued:3*hour/4};
  const before=structuredClone(gpu);
  const f=storageForecast({...row,credits:'10',reserved_credits:'9'},[gpu,meters[1]],0,0,null,[]);
  assert.equal(f.disconnectAt,hour/4);assert.equal(f.fullAt,null);
  assert.deepEqual(gpu,before);
});

test('confirmed delivery releases five slots and adds only the delivered units once',()=>{
  const f=storageForecast(row,meters,0,5,{at:hour,units:2},[]);
  assert.equal(f.fullAt,3*hour);
  const cancelled=storageForecast(row,meters,0,5,{at:hour,units:0},[]);
  assert.equal(cancelled.fullAt,3*hour);
});

test('sale on an acquired warehouse funds an inherited debt before ordinary invoices',()=>{
  const extra={...meters[1],cycle:hour,units:5,selling:true};
  const due=[{debt_due:hour,assumed_debt:'40'}];
  const f=storageForecast({...row,mode:'monetize',stored_data:0,credits:'0'},[...meters,extra],0,0,null,due);
  assert.equal(f.disconnectAt,hour);assert.equal(f.reason,'upkeep');
  due[0].assumed_debt='46';
  assert.equal(storageForecast({...row,mode:'monetize',stored_data:0,credits:'0'},[...meters,extra],0,0,null,due).reason,'lot_debt');
});

test('purchase budget stops income on default and still settles later inherited debts from free cash',()=>{
  const due=[{debt_due:hour/2,assumed_debt:'40'},{debt_due:hour,assumed_debt:'3'}];
  const f=storageForecast({...row,credits:'25',reserved_credits:'5',mode:'monetize'},meters,0,0,null,due,
    {requests:0,losses:[{at:2*hour,units:10}]});
  assert.equal(f.disconnectAt,hour/2);
  assert.deepEqual(f.budget,{freeAtEnd:'12',revenue:0,paidUpkeep:5,paidDebts:'3',unpaid:'40',requested:0,used:0,observedLoss:10,stolen:0});
});

test('requests use whole batches and protected losses cannot consume stock',()=>{
  const f=storageForecast({...row,mode:'monetize',stored_data:16,protection_until:hour,credits:'90071992547409930'},
    meters,0,0,null,[],{requests:2,losses:[{at:hour/2,units:10},{at:2*hour,units:10}]});
  assert.deepEqual(f.budget,{freeAtEnd:'90071992547409735',revenue:45,paidUpkeep:240,paidDebts:'0',unpaid:'0',requested:20,used:10,observedLoss:20,stolen:1});
});
