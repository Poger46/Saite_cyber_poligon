import test from 'node:test';
import assert from 'node:assert/strict';
import {incidentAudience,persistEvents} from '../src/incident-events.mjs';

test('incident audiences include both corporations in one current-membership query without duplicates',async()=>{
 const calls=[];const client={query:async(sql,params)=>{calls.push({sql,params});return{rows:[{player_id:'attacker'},{player_id:'teammate'},{player_id:'defender'},{player_id:'defender-peer'}]};}};
 assert.deepEqual(await incidentAudience(client,{attacker_id:'attacker',defender_id:'defender',attacker_corporation_id:'corp-a',defender_corporation_id:'corp-b'}),['attacker','defender','teammate','defender-peer']);
 assert.equal(calls.length,1);assert.deepEqual(calls[0].params,[['corp-a','corp-b']]);assert.match(calls[0].sql,/status='ACTIVE'/);
});
test('system targets and null corporations do not broaden event audience',async()=>{
 const client={query:async()=>{throw Error('No corporation query expected');}};
 assert.deepEqual(await incidentAudience(client,{attacker_id:'a'}),['a']);
});
test('audiences are not cached across membership changes',async()=>{
 let rows=[{player_id:'peer'}];const client={query:async()=>({rows})};const i={attacker_id:'a',attacker_corporation_id:'corp'};
 assert.deepEqual(await incidentAudience(client,i),['a','peer']);rows=[];assert.deepEqual(await incidentAudience(client,i),['a']);
});
test('event persistence batches recipient envelopes in one SQL call',async()=>{
 const calls=[],records=[{event_id:'1',player_id:'a',event_type:'incident',payload:{serverSequence:1}},{event_id:'2',player_id:'b',event_type:'incident',payload:{serverSequence:2}}];
 await persistEvents({query:async(...args)=>calls.push(args)},records);
 assert.equal(calls.length,1);assert.deepEqual(JSON.parse(calls[0][1][0]),records);assert.match(calls[0][0],/jsonb_to_recordset/);
});
test('empty event audiences do not issue SQL; persistence errors remain observable',async()=>{
 await persistEvents({query:()=>{throw Error('unexpected');}},[]);
 await assert.rejects(persistEvents({query:async()=>{throw Error('db failed');}},[{}]),/db failed/);
});
