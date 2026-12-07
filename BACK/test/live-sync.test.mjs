import test from 'node:test';
import assert from 'node:assert/strict';
import {createRefreshQueue,patchIncident,clientUUID,mergeProfile} from '../../FRONT/live-sync.mjs';
test('HTTP LAN UUID fallback is a valid version-4 UUID',()=>{
 const source={getRandomValues:bytes=>{bytes.fill(255);return bytes;}};
 assert.equal(clientUUID(source),'ffffffff-ffff-4fff-bfff-ffffffffffff');
 assert.equal(clientUUID({randomUUID:()=> 'native'}),'native');
});
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
test('refresh bursts are coalesced and all callers receive the result',async()=>{
 let calls=0;const refresh=createRefreshQueue(async()=>++calls,5);
 assert.deepEqual(await Promise.all(Array.from({length:20},()=>refresh())),Array(20).fill(1));
 assert.equal(calls,1);
});
test('requests during an in-flight refresh wait for one trailing refresh',async()=>{
 let calls=0,active=0,peak=0,release;
 const refresh=createRefreshQueue(async()=>{calls++;active++;peak=Math.max(peak,active);if(calls===1)await new Promise(r=>release=r);active--;return calls;},5);
 const first=refresh(true);await pause(1);const next=Array.from({length:15},()=>refresh());release();
 assert.equal(await first,1);assert.deepEqual(await Promise.all(next),Array(15).fill(2));assert.equal(peak,1);
});
test('failed refreshes do not poison the queue',async()=>{
 let calls=0;const refresh=createRefreshQueue(async()=>{if(!calls++)throw Error('offline');return 'recovered';},1);
 await assert.rejects(refresh(),/offline/);assert.equal(await refresh(),'recovered');
});
test('incident updates retain display names and preserve other incidents',()=>{
 const state={incidents:[{id:'a',target_name:'Gateway',minigame_state:{step:1}},{id:'b'}]};
 assert.equal(patchIncident(state,{incident:{id:'a',minigame_state:{step:2}}}),true);
 assert.equal(state.incidents[0].target_name,'Gateway');assert.equal(state.incidents[0].minigame_state.step,2);assert.equal(state.incidents[1].id,'b');
});
test('new, finished, reward and team-assignment events require authoritative refresh',()=>{
 for(const payload of [{id:'new'},{id:'a',finished_at:'now'},{incident:{id:'a'},reward:{credits:10}},{incident:{id:'a'},assignment:{}}]){
  const state={incidents:[{id:'a'}]};assert.equal(patchIncident(state,payload),false);assert.deepEqual(state.incidents,[{id:'a'}]);
 }
 const completed={incidents:[{id:'a',finished_at:'now'}]};
 assert.equal(patchIncident(completed,{id:'a'}),true);assert.equal(completed.incidents[0].finished_at,'now');
});
test('known visible target can be inserted and aborted without dropping other state',()=>{
 const profile={player:{id:'p',displayName:'Runner'},nodes:[{id:'n',name:'Gateway',owner_type:'SYSTEM'}],incidents:[],resources:[{quantity:10}]};
 assert.equal(patchIncident(profile,{id:'i',attacker_id:'p',target_node_id:'n'}),true);
 assert.equal(profile.incidents[0].target_name,'Gateway');assert.equal(profile.incidents[0].attacker_name,'Runner');
 assert.equal(patchIncident(profile,{incident:{id:'i',finished_at:'now',winner_role:'ABORTED'}}),true);
 assert.equal(profile.resources[0].quantity,10);
 assert.equal(patchIncident(profile,{id:'hidden',attacker_id:'p',target_node_id:'unknown'}),false);
 assert.equal(patchIncident(profile,{incident:{id:'i'},itemCode:'script'}),false);
});
test('profile references merge only against the matching previous version',()=>{
 const old={referenceVersion:'one',nodes:[{id:'n'}],itemCatalog:{a:1},resources:[{quantity:10}]};
 const updated=mergeProfile(old,{referenceVersion:'one',referenceUnchanged:true,resources:[{quantity:7}]});
 assert.equal(updated.nodes,old.nodes);assert.equal(updated.resources[0].quantity,7);
 assert.throws(()=>mergeProfile(old,{referenceVersion:'two',referenceUnchanged:true}),/mismatch/);
 assert.throws(()=>mergeProfile(null,{referenceVersion:'one',referenceUnchanged:true}),/mismatch/);
 const full={nodes:[]};assert.equal(mergeProfile(old,full),full);
});
