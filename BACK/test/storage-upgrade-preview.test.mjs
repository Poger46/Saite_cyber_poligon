import test from 'node:test';
import assert from 'node:assert/strict';
import {equipmentUpgradePreview,storageCycle,invoice,hour} from '../src/recovery.mjs';

test('storage upgrade prices follow r5 for single and mixed-level fleets, including stopped nodes',()=>{
  for(const [levels,credits,data] of [[[1],480,23],[[1,1],640,30],[[2],1494,71],[[2,1],1946,92]]) {
    const meters=levels.map((level,id)=>({id,kind:'storage',level,since:null}));
    meters.push({id:'gpu',kind:'gpu',level:5});
    const result=equipmentUpgradePreview(0,meters);
    assert.deepEqual([result.credits,result.data],[credits,data]);
    assert.equal(result.next.level,levels[0]+1);
    assert.equal(equipmentUpgradePreview('missing',meters),null);
  }
});

test('first full hour at each quoted level matches production, capacity and upkeep',()=>{
  const quote=equipmentUpgradePreview('s',[{id:'s',kind:'storage'}]);
  for(const terms of [quote.current,quote.next]) {
    const state={stored_data:terms.capacity-5,mode:'accumulate'};
    assert.equal(storageCycle(state,0,terms.level).units,terms.production);
    assert.equal(state.stored_data,terms.capacity);
    assert.equal(storageCycle(state,0,terms.level).units,0);
    assert.equal(invoice({kind:'storage',level:terms.level,since:0,due:hour,accrued:0},hour),terms.upkeep);
  }
});
