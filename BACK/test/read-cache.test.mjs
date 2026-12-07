import test from 'node:test';
import assert from 'node:assert/strict';
import {createReadCache} from '../src/read-cache.mjs';
test('reference cache coalesces concurrent reads and isolates corporation keys',async()=>{
 const cache=createReadCache();let calls=0;
 const a=()=>cache.get('corp-a',async()=>++calls);
 assert.deepEqual(await Promise.all([a(),a(),a()]),[1,1,1]);
 assert.equal(await cache.get('corp-b',async()=>++calls),2);
});
test('reference cache expires and bounds stored entries',async()=>{
 let now=0,calls=0;const cache=createReadCache(10,1,()=>now),load=()=>++calls;
 assert.equal(await cache.get('a',load),1);now=11;assert.equal(await cache.get('a',load),2);
 await cache.get('b',load);assert.equal(await cache.get('a',load),4);
});
test('invalidation cannot resurrect an in-flight stale value',async()=>{
 const cache=createReadCache();let release;const old=cache.get('a',()=>new Promise(r=>release=r));await Promise.resolve();
 cache.clear();assert.equal(await cache.get('a',async()=> 'new'),'new');release('old');await old;
 assert.equal(await cache.get('a',async()=> 'wrong'),'new');
});
test('a failed load does not poison the cache',async()=>{
 const cache=createReadCache();await assert.rejects(cache.get('a',async()=>{throw Error('offline')}));
 assert.equal(await cache.get('a',async()=> 'ok'),'ok');
});
