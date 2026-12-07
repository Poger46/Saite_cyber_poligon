import test from 'node:test';
import assert from 'node:assert/strict';
import {forecastBidDebts} from '../src/bid-forecast.mjs';
import {hour} from '../src/recovery.mjs';

const company={debt:0, auction_state:'none', auction_case:null};
const lot=(id,amount,due=hour)=>({id,assumed_debt:String(amount),due,seller:'Продавец',source:'won'});
const gpu=()=>({id:'node',kind:'gpu',due:hour,since:0,accrued:0});

test('a missed lot leaves enough cash to pay the next smaller debt exactly',()=>{
  const [p]=forecastBidDebts(company,[],0,10n,[lot('a',12),lot('b',10)]);
  assert.deepEqual(p.debts.map(d=>[d.status,d.availableAfter]),[['overdue','10'],['paid','0']]);
  assert.deepEqual([p.caseDebt,p.available,p.opensCase],['12','0',true]);
});

test('inherited debt has priority over simultaneous upkeep, which can increase the opening case',()=>{
  const meter=gpu();
  const [p,last]=forecastBidDebts(company,[meter],0,9n,[lot('a',10),lot('b',5),lot('c',1,3*hour)]);
  assert.equal(p.caseDebt,'16');
  assert.equal(p.available,'4');
  assert.deepEqual(p.missedBills,[{kind:'gpu',node:'node',amount:'6'}]);
  assert.deepEqual([last.available,last.caseDebt,last.opensCase],['3','16',false]);
  assert.deepEqual(meter,gpu());
});

test('an earlier unpaid hardware invoice opens a case before a later auction debt',()=>{
  const meter={...gpu(),due:hour/2,since:-hour/2};
  const points=forecastBidDebts(company,[meter],0,3n,[lot('a',9,2*hour)]);
  assert.deepEqual(points.map(p=>[p.at,p.opensCase,p.caseDebt,p.available]),[
    [hour/2,true,'6','3'],[hour,false,'6','3'],[2*hour,false,'15','3']]);
});

test('existing arrears do not take cash until repaid or open a second case',()=>{
  const row={...company,auction_case:'existing',debt:7};
  const points=forecastBidDebts(row,[],0,10n,[lot('a',10,hour/2),lot('b',6,2*hour)]);
  assert.deepEqual(points.map(p=>[p.available,p.caseDebt,p.opensCase]),[
    ['0','7',false],['0','7',false],['0','13',false]]);
});

test('large credit amounts remain exact',()=>{
  const cash=90071992547409931234n;
  const [p]=forecastBidDebts(company,[],0,cash,[lot('a',cash)]);
  assert.deepEqual([p.debts[0].status,p.caseDebt,p.available],['paid','0','0']);
});
