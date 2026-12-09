import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {finishStorageUpgrade,hour,invoice} from '../src/recovery.mjs';
import {waveActions} from './wave1-test-actions.mjs';

async function equipment({db,request,company,invite}) {
  const org=await company('Equipment QA');
  const owner=await invite(org,'equipment_owner','OWNER');
  const {view,jump}=waveActions(db,request);
  await request('/wave1/support',{requestId:randomUUID()},owner);
  const initial=await view(owner);
  const nodes=initial.recovery.nodes.filter(n=>['gpu','support'].includes(n.kind));
  assert.deepEqual(nodes.map(n=>n.kind).sort(),['gpu','support']);
  if(process.env.WAVE1_TWO_TAB_BRIDGE==='1') {
    const {browserRun}=await import('./copy-browser.mjs');
    const storage=initial.recovery.nodes.find(n=>n.primary);
    const result=await browserRun({scenario:'equipment-offers',origin:'http://127.0.0.1:'+process.env.PORT,token:owner});
    assert.deepEqual(result.fundable,[storage.id]);
    console.log('GAP browser: support purchase visible, only the storage card offers equipment funding');
  }
  const snapshot=async node=>(await db.query(`SELECT c.credits,w.stored_data,m.equipment_level,m.upgrade_project,m.due_ms,
      (SELECT count(*) FROM wave1_recovery_receipts r WHERE r.corporation_id=c.id) receipts
    FROM wave1_meter m JOIN corporations c ON c.id=m.corporation_id
    JOIN wave1_companies w ON w.corporation_id=c.id WHERE m.node_id=$1`,[node])).rows[0];
  for(const node of nodes) {
    const before=await snapshot(node.id);
    assert.equal(before.equipment_level,1);
    assert.equal(node.upgrade,undefined);
    const payment={node:node.id,requestId:randomUUID(),credits:1,data:1,priceCredits:1,priceData:1,previousCredits:0,previousData:0};
    for(let i=0;i<2;i++) {
      const refusal=await request('/wave1/storage-upgrade',payment,owner,409);
      assert.equal(refusal.error.code,'LEVEL_CHANGED');
    }
    const legacy=await request('/corporations/proposals',{proposalType:'SERVER_UPGRADE',targetNodeId:node.id,upgradeType:'compute'},owner,409);
    assert.equal(legacy.error.code,'WAVE1_DEMO');
    assert.deepEqual(await snapshot(node.id),before);
    console.log('GAP '+node.kind+' L1: no equipment quote, funding refused twice (LEVEL_CHANGED), legacy proposal disabled; balance, stock, level, billing date and receipts unchanged');
  }
  await jump(Math.max(...nodes.map(n=>n.due)));
  await view(owner);
  await view(owner);
  for(const node of nodes) {
    const base=node.kind==='gpu'?6:2;
    const {rows}=await db.query("SELECT amount::int AS amount FROM economy_transactions WHERE corporation_id=$1 AND entity_id=$2 AND type='NODE_UPKEEP'",[org.id,node.id]);
    assert.deepEqual(rows,[{amount:-base}]);
    // Isolate the installed metering arithmetic from the missing player upgrade command.
    const meter={kind:node.kind,level:1,since:0,due:hour,accrued:0};
    finishStorageUpgrade(meter,hour/2);
    assert.equal(meter.due,hour);
    const first=invoice(meter,hour),next=invoice(meter,2*hour);
    assert.deepEqual([first,next],[base*1.5,base*2]);
    console.log('PASS '+node.kind+' real L1 charge once='+base+'; isolated metering with mid-hour L2='+first+', next full hour='+next);
  }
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
