import test from 'node:test';
import assert from 'node:assert/strict';
import {profileReference} from '../src/profile-reference.mjs';
test('reference suppression retains fresh sensitive game fields and does not mutate input',()=>{
 const p={corporation:{id:'c',credits:1},nodes:[{id:'n'}],itemCatalog:{x:1},incidents:[],resources:[]};
 const a=profileReference(p);assert.equal(a.referenceUnchanged,false);
 const b=profileReference({...p,corporation:{id:'c',credits:20}},a.referenceVersion);
 assert.equal(b.nodes,undefined);assert.equal(b.itemCatalog,undefined);assert.equal(b.corporation.credits,20);assert.ok(p.nodes);
});
test('different corporation, visible topology or catalog invalidates references',()=>{
 const p={corporation:{id:'c'},nodes:[{id:'n'}],itemCatalog:{x:1}};const a=profileReference(p);
 for(const changed of [{...p,corporation:{id:'other'}},{...p,nodes:[{id:'n'},{id:'new'}]},{...p,nodes:[{id:'n'}],itemCatalog:{x:2}}]){
  const b=profileReference(changed,a.referenceVersion);assert.equal(b.referenceUnchanged,false);assert.ok(b.nodes);
 }
});
