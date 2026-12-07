import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes,randomUUID,createHash } from 'node:crypto';
import { pool } from '../src/db.mjs';
if (!new URL(process.env.DATABASE_URL).pathname.startsWith('/hackgame_clustercheck_')) throw Error('Only a disposable clustercheck database is permitted');
const base='http://127.0.0.1:18080', sleep=ms=>new Promise(r=>setTimeout(r,ms));
const child=spawn(process.execPath,['src/launch.mjs'],{env:{...process.env,HOST:'127.0.0.1',PORT:'18080',WEB_WORKERS:'4'},stdio:['ignore','inherit','inherit']});
const closed=new Promise(r=>child.on('exit',r));const controllers=[];
async function call(path,token,body,operator=false){const r=await fetch(base+'/api/v1'+path,{method:body===undefined?'GET':'POST',headers:{connection:'close','content-type':'application/json',...(token?{authorization:`Bearer ${token}`}:{ } ),...(operator?{'x-operator-token':process.env.OPERATOR_TOKEN}:{})},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(8000)});return {status:r.status,data:await r.json()};}
async function runtime(){return(await call('/operator/runtime',null,undefined,true)).data;}
async function waitFor(fn,label){for(let i=0;i<100;i++){if(await fn())return;await sleep(100);}throw Error('Timeout: '+label);}
try{
 await waitFor(async()=>{try{return(await call('/ready')).status===200;}catch{return false;}},'ready');
 const runtimes=await Promise.all(Array.from({length:32},runtime)),pids=new Set(runtimes.map(x=>x.workerPid));assert.equal(pids.size,4);assert.ok(runtimes.some(x=>x.sweepLeader));
 const a=await pool.connect(),b=await pool.connect(),c=await pool.connect();
 try{await a.query('BEGIN');await b.query('BEGIN');await c.query('BEGIN');await a.query('SELECT * FROM game_sessions FOR SHARE');await b.query("SET LOCAL statement_timeout='1s'");await b.query('SELECT * FROM game_sessions FOR SHARE');await assert.rejects(c.query('SELECT * FROM game_sessions FOR UPDATE NOWAIT'),e=>e.code==='55P03');}finally{for(const x of[a,b,c]){await x.query('ROLLBACK');x.release();}}
 const players=[];for(let i=0;i<3;i++){
  const id=randomUUID(),corp=randomUUID(),token=randomBytes(32).toString('base64url');
  await pool.query('INSERT INTO corporations(id,name) VALUES($1,$2)',[corp,`CLUSTER ${i}`]);
  await pool.query('INSERT INTO players(id,username,password_hash,password_salt,display_name) VALUES($1,$2,$3,$4,$5)',[id,`cluster_${i}`,'0'.repeat(128),'0'.repeat(32),`Cluster ${i}`]);
  await pool.query("INSERT INTO corporation_memberships(id,corporation_id,player_id,role) VALUES($1,$2,$3,'OWNER')",[randomUUID(),corp,id]);
  const hash=createHash('sha256').update(`${process.env.TOKEN_SECRET}:${token}`).digest('hex');
  await pool.query("INSERT INTO player_sessions(id,player_id,token_hash,client_platform,expires_at) VALUES($1,$2,$3,'cluster-test',now()+interval '1 hour')",[randomUUID(),id,hash]);players.push({id,corp,token});
 }
 const target=randomUUID(),defNodes=[randomUUID(),randomUUID()];
 await pool.query("INSERT INTO nodes(id,owner_type,name,server_type,difficulty,loot) VALUES($1,'SYSTEM','cluster target','INFORMATION',1,'{\"credits\":0,\"experience\":0}')",[target]);
 for(const id of defNodes)await pool.query("INSERT INTO nodes(id,corporation_id,owner_type,name,server_type,difficulty,is_gateway) VALUES($1,$2,'PLAYER','cluster gateway','INFRASTRUCTURE',1,true)",[id,players[2].corp]);
 await pool.query("UPDATE game_sessions SET status='RUNNING',settings=settings||'{\"incomingPerNode\":1,\"incomingPerCorporation\":1,\"outgoingPerPlayer\":1}'::jsonb");
 const seen=Array.from({length:4},()=>[]);
 for(let i=0;i<4;i++){
  const ticket=await call('/events-ticket',players[0].token,{});assert.equal(ticket.status,201);
  const controller=new AbortController();controllers.push(controller);
  const r=await fetch(base+`/api/v1/events?ticket=${ticket.data.ticket}&compact=1`,{headers:{connection:'close'},signal:controller.signal});assert.equal(r.status,200);
  void(async()=>{let buffer='';try{for await(const chunk of r.body){buffer+=Buffer.from(chunk).toString();let k;while((k=buffer.indexOf('\n\n'))>=0){const e=buffer.slice(0,k);buffer=buffer.slice(k+2);const d=e.split('\n').find(x=>x.startsWith('data:'));if(d)seen[i].push(JSON.parse(d.slice(5)));}}}catch{}})();
  assert.equal((await call(`/events?ticket=${ticket.data.ticket}`)).status,401);
 }
 await waitFor(()=>seen.every(x=>x.some(e=>e.type==='state.snapshot')),'snapshots');
 const full=await call('/me?compact=1',players[0].token);assert.ok(full.data.referenceVersion);assert.ok(full.data.nodes);
 const compact=await call('/me?compact=1&reference='+full.data.referenceVersion,players[0].token);
 assert.equal(compact.data.referenceUnchanged,true);assert.equal(compact.data.nodes,undefined);assert.ok(compact.data.resources);
 const other=await call('/me?compact=1&reference='+full.data.referenceVersion,players[1].token);
 assert.equal(other.data.referenceUnchanged,false);assert.ok(other.data.nodes);
 const obsolete=await call('/me?compact=1&reference=obsolete',players[0].token);assert.ok(obsolete.data.nodes);
 const started=await call('/incidents',players[0].token,{targetNodeId:target});assert.equal(started.status,201);
 await waitFor(()=>seen.every(x=>x.some(e=>e.type==='incident'&&(e.payload.incident||e.payload).id===started.data.id)),'cross-worker start broadcast');
 await call(`/incidents/${started.data.id}/abort`,players[0].token,{});
 await waitFor(()=>seen.every(x=>x.some(e=>e.type==='incident'&&(e.payload.incident||e.payload).finished_at)),'cross-worker abort broadcast');
 const race=await Promise.all(players.slice(0,2).map(p=>call('/incidents',p.token,{targetNodeId:target})));
 assert.equal(race.filter(x=>x.status===201).length,1);assert.equal(race.filter(x=>x.status===409).length,1);
 for(let i=0;i<2;i++)if(race[i].status===201)await call(`/incidents/${race[i].data.id}/abort`,players[i].token,{});
 const outgoing=await Promise.all(Array.from({length:8},()=>call('/incidents',players[0].token,{targetNodeId:target})));
 assert.equal(outgoing.filter(x=>x.status===201).length,1);assert.ok(outgoing.every(x=>[201,409].includes(x.status)));
 await call(`/incidents/${outgoing.find(x=>x.status===201).data.id}/abort`,players[0].token,{});
 const corpRace=await Promise.all(players.slice(0,2).map((p,i)=>call('/incidents',p.token,{targetNodeId:defNodes[i]})));
 assert.equal(corpRace.filter(x=>x.status===201).length,1);assert.equal(corpRace.filter(x=>x.status===409).length,1);
 for(let i=0;i<2;i++)if(corpRace[i].status===201)await call(`/incidents/${corpRace[i].data.id}/abort`,players[i].token,{});
 await pool.query("UPDATE game_sessions SET status='PAUSED'");assert.equal((await call('/incidents',players[0].token,{targetNodeId:target})).data.error.code,'GAME_NOT_RUNNING');
 await pool.query("UPDATE game_sessions SET status='RUNNING'");
 const attempts=await Promise.all(Array.from({length:11},()=>call('/auth/login',null,{username:'absent_cluster_user',password:'not-the-password'})));
 assert.equal(attempts.filter(x=>x.status===401).length,10);assert.equal(attempts.filter(x=>x.status===429).length,1);
 // Verify replacement of the scheduler worker, on this disposable child cluster only.
 const leader=runtimes.find(x=>x.sweepLeader).workerPid;assert.ok(pids.has(leader));process.kill(leader,'SIGKILL');
 await waitFor(async()=>{try{const r=await Promise.all(Array.from({length:16},runtime));return new Set(r.map(x=>x.workerPid)).size===4&&!r.some(x=>x.workerPid===leader)&&r.some(x=>x.sweepLeader);}catch{return false;}},'worker replacement and leader election');
 process.env.BASE_URL=base;
 await import('./smoke.mjs');
 console.log('CLUSTER CHECK PASSED: 4 workers, shared tickets/rate limits, SSE fanout, node/corporation/player admission, session SHARE/exclusive pause, worker replacement, full game smoke');
}finally{for(const c of controllers)c.abort();child.kill('SIGTERM');await closed;await pool.end();}
