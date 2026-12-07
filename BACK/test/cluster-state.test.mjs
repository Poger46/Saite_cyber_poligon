import test from 'node:test';
import assert from 'node:assert/strict';
import { createClusterState } from '../src/cluster-state.mjs';
import { lockAttackAdmission } from '../src/attack-admission.mjs';
test('tickets cross workers, expire and can be consumed only once',()=>{
 let time=1;const s=createClusterState(()=>time);
 s.handle('ticket-put',{key:'one',playerId:'a'},1);
 assert.equal(s.handle('ticket-take',{key:'one'},2).playerId,'a');
 assert.equal(s.handle('ticket-take',{key:'one'},3),null);
 s.handle('ticket-put',{key:'two',playerId:'a'},1);time+=30000;
 assert.equal(s.handle('ticket-take',{key:'two'},2),null);
});
test('rate limits are shared, pruned and not multiplied by worker count',()=>{
 let time=0;const s=createClusterState(()=>time),d={key:'login',maximum:2,windowMs:100};
 assert.equal(s.handle('limit',d,1),true);assert.equal(s.handle('limit',d,2),true);assert.equal(s.handle('limit',d,3),false);
 time=100;s.prune();assert.equal(s.handle('limit',d,4),true);
});
test('connection accounting survives worker loss and sequences do not collide',()=>{
 const s=createClusterState();s.handle('connection',{playerId:'a',delta:1},1);s.handle('connection',{playerId:'a',delta:1},2);
 assert.equal(s.handle('connections'),2);s.removeWorker(1);assert.equal(s.handle('connections',{playerId:'a'}),1);
 assert.equal(s.handle('sequence',{count:3},1),1);assert.equal(s.handle('sequence',{count:2},2),4);
});
test('admission locks include all competing resources in deterministic order',async()=>{
 const calls=[];await lockAttackAdmission({query:async(sql,p)=>calls.push([sql,p[0]])},'p',{id:'n',corporation_id:'c'});
 assert.deepEqual(calls.map(x=>x[1]),['attack:corporation:c','attack:node:n','attack:player:p']);
 assert.ok(calls.every(x=>x[0].includes('pg_advisory_xact_lock')));
});
