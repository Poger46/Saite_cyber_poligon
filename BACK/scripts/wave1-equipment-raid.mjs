import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import {hour} from '../src/recovery.mjs';
import {depositCorporate} from '../src/storage-lots.mjs';
import {waveActions} from './wave1-test-actions.mjs';

async function equipment(ctx) {
  const {db}=ctx;
  const clockRead='SELECT floor(extract(epoch FROM (clock_timestamp()-epoch))*1000)::bigint AS ms FROM wave1_clock';
  assert.match((await db.query('SELECT current_database() AS db')).rows[0].db,/^qa_recovery_[0-9a-f]{12}$/);
  let now=Number((await db.query(clockRead)).rows[0].ms);
  // Pin just the game clock read for HTTP and worker connections in this QA process.
  const realQuery=pg.Client.prototype.query;
  pg.Client.prototype.query=function(sql,...args) {
    if(sql===clockRead) return realQuery.call(this,'SELECT $1::bigint AS ms',[now]);
    return realQuery.call(this,sql,...args);
  };
  try {
    for(const kind of ['gpu','support']) await checkLevels(ctx,kind,ms=>{now=ms;});
  } finally {pg.Client.prototype.query=realQuery;}
}

async function checkLevels({db,request,company,invite},kind,setTime) {
  const org=await company('Equipment '+kind);
  const owner=await invite(org,'owner_'+kind,'OWNER');
  const view=async()=>(await request('/me',null,owner)).wave;
  const post=(cmd,status=200)=>request('/wave1/equipment-upgrade',cmd,owner,status);
  if(kind==='support') await request('/wave1/support',{requestId:randomUUID()},owner);
  const initial=await view();
  const node=initial.recovery.nodes.find(n=>n.kind===kind);
  const amount=kind==='gpu'?600:300, data=kind==='gpu'?30:15, fee=kind==='gpu'?6:2, capacity=kind==='gpu'?90:4;
  const stamp=initial.recovery.now;
  assert.equal(node.due,stamp+hour);
  const quote=state=>state.recovery.nodes.find(n=>n.id===node.id).upgrade;
  const cmd=(q,credits,units)=>({node:node.id,requestId:randomUUID(),priceCredits:q.credits,priceData:q.data,
    previousCredits:q.paidCredits??0,previousData:q.paidData??0,credits,data:units});
  const q=quote(initial);
  assert.deepEqual([q.credits,q.data,q.current.level,q.current.capacity,q.current.upkeep],[amount,data,1,capacity,fee]);
  // Use a real L2 warehouse to fit the later L3 contribution.
  const warehouse=initial.recovery.nodes.find(n=>n.primary);
  await request('/wave1/storage-upgrade',{node:warehouse.id,requestId:randomUUID(),priceCredits:480,priceData:23,
    previousCredits:0,previousData:0,credits:480,data:23},owner);
  const prepared=await view();
  await depositCorporate(db,org.id,200-prepared.storedData,stamp,'QA_OPENING');
  await db.query('UPDATE wave1_companies SET stored_data=200 WHERE corporation_id=$1',[org.id]);
  await db.query('UPDATE corporations SET credits=10000,server_slot_limit=10 WHERE id=$1',[org.id]);
  const first=cmd(q,amount,1);
  const [a,b]=await Promise.all([post(first),post(first)]);
  assert.deepEqual(a,b);assert.equal(a.complete,false);
  const partial=await view();
  assert.deepEqual([partial.credits,partial.storedData,quote(partial).current.level,quote(partial).current.upkeep], [String(10000-amount),199,1,fee]);
  if(kind==='support') await request('/wave1/support',{requestId:randomUUID()},owner);
  else {
    // The MVP obtains a second GPU through an auction. Seed a second owned meter on this copy.
    const extra=randomUUID();
    await db.query(`INSERT INTO nodes(id,corporation_id,owner_type,name,server_type,difficulty,parent_node_id,visibility)
      SELECT $2,$1,'PLAYER','GPU L1','INFRASTRUCTURE',1,gateway_id,'BEHIND_GATEWAY' FROM wave1_companies WHERE corporation_id=$1`,[org.id,extra]);
    await db.query("INSERT INTO wave1_meter(node_id,corporation_id,kind,due_ms) VALUES($1,$2,'gpu',$3)",[extra,org.id,node.due]);
  }
  setTime(stamp+hour/2);
  const mid=await view();
  const pinned=quote(mid);
  const peer=mid.recovery.nodes.find(n=>n.kind===kind&&n.id!==node.id).upgrade;
  assert.deepEqual([pinned.credits,pinned.data,pinned.paidCredits,pinned.paidData,peer.credits,peer.data],
    [amount,data,amount,1,kind==='gpu'?800:400,kind==='gpu'?40:20]);
  const last=cmd(pinned,0,data-1);
  const [x,y]=await Promise.all([post(last),post(last)]);
  assert.deepEqual(x,y);assert.ok(x.complete);
  assert.deepEqual(await post(first),a);
  const installed=await view();
  assert.deepEqual([installed.credits,installed.storedData,installed.training.actions],[mid.credits,mid.storedData-data+1,mid.training.actions-1]);
  assert.deepEqual(quote(installed).current,{level:2,capacity:capacity*2,upkeep:fee*2});
  const meter=async()=>(await db.query('SELECT due_ms,accrued,running_since,upgrade_basis FROM wave1_meter WHERE node_id=$1',[node.id])).rows[0];
  const m=await meter();
  assert.deepEqual([Number(m.due_ms),Number(m.running_since),Number(m.accrued),Number(m.upgrade_basis)],[node.due,stamp+hour/2,fee*hour/2,amount]);
  setTime(node.due);await view();await view();
  setTime(node.due+hour);const beforeL3=await view();
  const bills=(await db.query("SELECT amount::int AS amount FROM economy_transactions WHERE entity_id=$1 AND type='NODE_UPKEEP' ORDER BY created_at",[node.id])).rows;
  assert.deepEqual(bills.map(b=>b.amount),[-fee*1.5,-fee*2]);
  const next=quote(beforeL3);
  assert.deepEqual([next.credits,next.data],kind==='gpu'?[2433,122]:[1217,61]);
  const partialL3=cmd(next,100,10);
  const paid=await post(partialL3);
  assert.deepEqual(await post(partialL3),paid);
  const q3=quote(await view());
  let final=cmd(q3,next.credits-100,next.data-10);
  if(process.env.WAVE1_TWO_TAB_BRIDGE==='1') {
    const {browserRun}=await import('./copy-browser.mjs');
    const result=await browserRun({scenario:'equipment-finish-l3',node:node.id,token:owner,origin:'http://127.0.0.1:'+process.env.PORT});
    assert.deepEqual([result.cmd.credits,result.cmd.data],[final.credits,final.data]);
    final=result.cmd;
  }
  const [r1,r2]=await Promise.all([post(final),post(final)]);
  assert.deepEqual(r1,r2);assert.equal(r1.level,3);
  const end=await view(),q4=quote(end);
  assert.deepEqual([BigInt(beforeL3.credits)-BigInt(end.credits),beforeL3.storedData-end.storedData,beforeL3.training.actions-end.training.actions],
    [BigInt(next.credits),next.data,1]);
  assert.deepEqual([q4.current.level,q4.current.capacity,q4.current.upkeep,q4.next.level],[3,capacity*3,fee*3,4]);
  assert.deepEqual([q4.credits,q4.data],kind==='gpu'?[4781,240]:[2391,120]);
  if(kind==='support') {
    const offer=await request('/wave1/support',{action:'preview',requestId:randomUUID()},owner);
    assert.deepEqual(end.supportPurchase,{price:1150,data:23});
    assert.deepEqual([offer.preview.price,offer.preview.data],[1150,23]);
  }
  const l4=await post(cmd(q4,1,1));
  assert.deepEqual([l4.level,l4.complete,l4.paidCredits,l4.paidData],[3,false,1,1]);
  const charges=(await db.query("SELECT count(*)::int AS n,sum(amount)::int AS total FROM economy_transactions WHERE entity_id=$1 AND type='EQUIPMENT_CONTRIBUTION'",[node.id])).rows[0];
  assert.deepEqual(charges,{n:5,total:-amount-next.credits-1});
  console.log(`PASS ${kind} installments: fixed L2 ${amount}/${data}, new peer ${peer.credits}/${peer.data}, half-hour/full-hour bills ${-bills[0].amount}/${-bills[1].amount}; L3 ${next.credits}/${next.data}, L4 ${q4.credits}/${q4.data} accepted 1/1; replays kept one charge per installment`);
}

async function raid({db,request,company,invite}) {
  const org=await company('System raid QA');
  const owner=await invite(org,'raid_director','OWNER');
  const runner=await invite(org,'raid_runner','MEMBER',true);
  const {me,view,one,jump,due,cmd,access}=waveActions(db,request);
  const player=(await me(runner)).player.id;
  const member=(await me(owner)).corporation.members.find(m=>m.id===player);
  await request('/corporations/members/'+player+'/payroll',{version:member.payroll_version,hack_credit_pct:25},owner,200,'PATCH');
  await db.query('UPDATE wave1_training_target SET stock=30 WHERE singleton');
  const start=await me(runner);
  assert.equal(start.wave.training.phase,'unknown');
  const foreignGateways=start.nodes.filter(node=>node.is_gateway && node.owner_type==='PLAYER' && node.corporation_id!==org.id);
  const internalNodes=start.nodes.filter(node=>!node.is_gateway);
  console.log(`OBS map before first scan: other player gateways=${foreignGateways.length}, non-gateway nodes=${internalNodes.length}`);
  const win=await access(org,runner);
  const path='/wave1/training';
  await Promise.all([request(path,win,runner),request(path,win,runner)]);
  const shipment=await cmd(runner,'transfer',{amount:10});
  await request(path,shipment,runner);
  assert.equal((await view(runner)).reserved,10);
  await jump(await due(org));
  await Promise.all([me(runner),me(runner)]);
  await request(path,shipment,runner);
  const end=await me(runner);
  assert.equal(Number(end.player.personalCredits)-Number(start.player.personalCredits),150);
  assert.equal(BigInt(end.wave.credits)-BigInt(start.wave.credits),450n);
  assert.equal(end.wave.storedData-start.wave.storedData,10);
  assert.equal(end.wave.occupied-start.wave.occupied,10);
  assert.equal(end.wave.reserved,0);
  assert.equal(end.wave.training.allowance,20);
  assert.equal((await one('SELECT stock FROM wave1_training_target WHERE singleton')).stock,20);
  const events=(await db.query("SELECT kind,amount,personal FROM wave1_training_events WHERE corporation_id=$1 AND player_id=$2 AND kind IN ('TRANSFER','WIN') ORDER BY kind",[org.id,player])).rows;
  assert.deepEqual(events,[{kind:'TRANSFER',amount:10,personal:0},{kind:'WIN',amount:600,personal:150}]);
  const rewards=end.corporation.transactions.filter(e=>e.type==='INCIDENT_REWARD');
  assert.equal(rewards.length,1);
  assert.equal(Number(rewards[0].amount),450);
  console.log('PASS system raid L2 over HTTP: scan, route, decode, transfer; target 30 -> 20, company stock +10, reservation 10 -> 0; one WIN 600, player +150, one treasury entry +450, one delivery after retries');
}

export async function checkEconomy(ctx,suite) {
  if(suite==='equipment') return equipment(ctx);
  assert.equal(suite,'raid');
  return raid(ctx);
}
