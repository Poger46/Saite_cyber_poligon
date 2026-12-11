import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mock} from 'node:test';
import {kitAuctionFixture} from './wave1-kit-saving-cases.mjs';
import {advance,createProbe,rows,waitForTick} from './wave1-kit-restart-cases.mjs';

const hour=3600000;
// Checkpoints list free credits, buffer, sale entries, active plan and notice writes.
const cases=[
  {name:'empty',free:1790,stock:0,expected:[[1790,0,0,true,0],[1800,0,1,false,1],[1800,20,1,false,1]]},
  {name:'partial',free:1787,stock:5,expected:[[1792,0,1,true,0],[1800,2,2,false,1],[1800,22,2,false,1]]},
  {name:'exact',free:1790,stock:10,expected:[[1800,0,1,false,1],[1800,10,1,false,1],[1800,30,1,false,1]]},
  {name:'stopped',free:1790,stock:120,expected:[[1790,120,0,false,0],[1790,120,0,false,0],[1790,120,0,false,0]]}
];

async function check(db,tick,log=false) {
  const snapshot=await rows(db);
  const links=(await db.query('SELECT lot,name,reached FROM kit_boundary_case')).rows;
  assert.equal(links.length,cases.length);
  for(const test of cases) {
    const link=links.find(item=>item.name===test.name);
    const r=snapshot.find(item=>item.lot===link.lot);
    const actual=[r.free,r.external_data,r.sales-r.baseline_sales,r.kit_saving,r.notices];
    const expected=test.expected[[0,1,3].indexOf(tick)];
    assert.deepEqual(actual,expected,test.name+' at tick '+tick);
    assert.deepEqual([Number(r.kit_goal),Number(r.reserved_credits),r.nodes,r.kit_used,Number(r.next_bill)],
      [test.name==='stopped'?1920:1800,20,0,false,Number(r.first_bill)+tick*hour]);
    assert.equal(r.kit_reached_ms,expected[4]?(link.reached??r.first_bill):null);
    if(log) console.log(`OBS boundaries ${test.name} tick=${tick} free=${r.free} stock=${r.external_data} sales=${actual[2]} active=${r.kit_saving} notices=${r.notices}`);
  }
  return snapshot;
}

export async function beforeStart(db,phase) {
  assert.ok(['boundaries-prepare','boundaries-resume'].includes(phase));
  if(phase==='boundaries-prepare') {
    // Inject balances and issue commands before the next background tick. The
    // resume process runs its real scheduler against these committed decisions.
    mock.timers.enable({apis:['setInterval']});
    return;
  }
  const before=await check(db,0);
  assert.ok(before.every(r=>r.last_pid!==process.pid));
  await advance(db,Number(before[0].first_bill)+100);
  assert.deepEqual(await rows(db),before);
}

export async function checkPhase(ctx,phase) {
  const {db}=ctx;
  if(phase==='boundaries-resume') {
    await waitForTick(db,1);
    const first=await check(db,1,true);
    await advance(db,Number(first[0].first_bill)+2*hour+100);
    await waitForTick(db,3);
    await check(db,3,true);
    console.log(`PASS boundaries-resume pid=${process.pid} four company states verified after one and three offline hours`);
    return;
  }
  const {participant,sellAll,act,one}=await kitAuctionFixture(ctx);
  const owners=[];
  for(const test of cases) {
    const owner=await participant();
    owners.push({owner,test,lot:await sellAll(owner)});
  }
  await createProbe(db);
  await db.query('CREATE TABLE kit_boundary_case(lot uuid PRIMARY KEY,name text UNIQUE,reached bigint)');
  const first=Number((await one('SELECT floor(extract(epoch FROM(clock_timestamp()-epoch))*1000) AS ms FROM wave1_clock')).ms)+hour;
  for(const {owner,test,lot} of owners) {
    await db.query('UPDATE corporations SET credits=$2 WHERE id=$1',[owner.id,test.free+20]);
    await db.query('UPDATE wave1_companies SET reserved_credits=20,external_data=0,next_bill=$2 WHERE corporation_id=$1',[owner.id,first]);
    const old={node:lot,amount:1920,requestId:randomUUID()};
    const originalReceipt=await act(owner.token,'kit-save',old);
    await db.query('UPDATE wave1_companies SET external_data=$2 WHERE corporation_id=$1',[owner.id,test.stock]);
    await db.query(`INSERT INTO kit_restart_probe SELECT $1,1800,$2,$3,count(*)::int FROM economy_transactions
      WHERE corporation_id=$4 AND type='GATEWAY_SALE'`,[lot,first,process.pid,owner.id]);
    const snapshot=async()=>(await rows(db)).find(r=>r.lot===lot);
    const before=await snapshot();
    assert.deepEqual([before.free,before.external_data,Number(before.reserved_credits),Number(before.kit_goal),before.kit_saving],
      [test.free,test.stock,20,1920,true]);
    if(test.name==='partial') {
      for(const amount of [1799,1800.5]) {
        assert.equal((await act(owner.token,'kit-save',{node:lot,amount},400)).error.code,'KIT_GOAL');
        assert.deepEqual(await snapshot(),before);
      }
    }
    const stop=test.name==='stopped';
    const action=stop?'kit-stop':'kit-save';
    const command={node:lot,requestId:randomUUID(),...(stop?{}:{amount:1800})};
    const [receipt,retry]=await Promise.all([act(owner.token,action,command),act(owner.token,action,command)]);
    assert.deepEqual(retry,receipt);
    const after=await snapshot();
    assert.equal((await act(owner.token,'kit-save',{...command,amount:1810},409)).error.code,'REPLAY_CONFLICT');
    assert.deepEqual(await act(owner.token,'kit-save',old),originalReceipt);
    assert.deepEqual(await snapshot(),after,'old retry must not restore previous settings');
    await db.query('INSERT INTO kit_boundary_case VALUES($1,$2,$3)',[lot,test.name,after.kit_reached_ms]);
  }
  await check(db,0,true);
  console.log(`PASS boundaries-prepare pid=${process.pid} empty, partial, exact, stopped, reserved balance, invalid goals, concurrent retries and stale receipt`);
}
