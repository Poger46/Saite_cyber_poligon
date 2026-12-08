import assert from 'node:assert/strict';
import {kitAuctionFixture} from './wave1-kit-saving-cases.mjs';
import {advance,createProbe,rows,waitForTick} from './wave1-kit-restart-cases.mjs';
import {browserRun} from './copy-browser.mjs';

const hour=3600000;
function checkDecision(row,tick) {
  const raised=row.goal===1920;
  const hoursAfterDecision=tick-1;
  const completed=raised && hoursAfterDecision>=13;
  const free=raised?Math.min(1920,1795+10*hoursAfterDecision):1795;
  const stock=raised?Math.max(0,10*hoursAfterDecision-125):Math.min(120,10*hoursAfterDecision);
  const sales=2+(raised?Math.min(13,hoursAfterDecision):0);
  assert.deepEqual([Number(row.kit_goal),row.kit_saving,row.free,row.external_data,row.sales-row.baseline_sales,
    row.notices,row.kit_reached_ms,row.kit_used,row.nodes,Number(row.reserved_credits),Number(row.next_bill)],
    [row.goal,raised&&!completed,free,stock,sales,completed?1:0,completed?String(Number(row.first_bill)+13*hour):null,
      false,0,20,Number(row.first_bill)+tick*hour]);
}

export async function beforeStart(db,phase) {
  assert.ok(['decision-prepare','decision-resume'].includes(phase));
  if(phase==='decision-prepare') return;
  const saved=await rows(db);
  assert.deepEqual(saved.map(r=>r.goal),[1800,1920,1920]);
  for(const row of saved) {
    assert.notEqual(process.pid,row.last_pid);
    checkDecision(row,1);
  }
  await advance(db,Number(saved[0].first_bill)+hour+100);
  assert.deepEqual(await rows(db),saved);
}

export async function checkPhase(ctx,phase) {
  const {db}=ctx;
  if(phase==='decision-prepare') {
    const {participant,sellAll,act,one}=await kitAuctionFixture(ctx);
    const cases=[];
    for(const method of ['kit-turn-off','kit-change-goal','direct']) {
      const owner=await participant();
      cases.push({owner,method,lot:await sellAll(owner)});
    }
    await createProbe(db);
    const first=Number((await one('SELECT floor(extract(epoch FROM(clock_timestamp()-epoch))*1000) AS ms FROM wave1_clock')).ms)+hour;
    for(const {owner,lot,method} of cases) {
      // 1782 free + 3 from the initial buffer, then 10 from one actual scheduler tick.
      await db.query('UPDATE corporations SET credits=1802 WHERE id=$1',[owner.id]);
      await db.query('UPDATE wave1_companies SET next_bill=$2,external_data=3,reserved_credits=20 WHERE corporation_id=$1',[owner.id,first]);
      await db.query(`INSERT INTO kit_restart_probe SELECT $1,$2,$3,$4,count(*)::int FROM economy_transactions
        WHERE corporation_id=$5 AND type='GATEWAY_SALE'`,[lot,method==='kit-turn-off'?1800:1920,first,process.pid,owner.id]);
      await act(owner.token,'kit-save',{node:lot,amount:1800});
    }
    await advance(db,first+100);
    for(const r of await waitForTick(db,1)) {
      assert.deepEqual([Number(r.kit_goal),r.kit_saving,r.free,r.external_data,r.sales-r.baseline_sales,r.notices],[1800,true,1795,0,2,0]);
    }
    for(const {owner,lot,method} of cases) {
      if(method==='direct') await act(owner.token,'kit-save',{node:lot,amount:1920});
      else {
        const receipt=await browserRun({origin:ctx.origin,token:owner.token,scenario:method});
        assert.equal(receipt.action,method==='kit-turn-off'?'kit-stop':'kit-save');
      }
    }
    for(const row of await rows(db)) checkDecision(row,1);
    console.log(`PASS decision-prepare pid=${process.pid} browser stop, browser edit 1800->1920 with one kit-save and zero kit-stop, active-to-active API change; free=1795 in all three companies`);
    return;
  }
  // No HTTP requests from any owner after restarting. Observe the persisted schedule using only SQL.
  for(const tick of [2,13,14,15]) {
    const first=Number((await rows(db))[0].first_bill);
    if(tick!==2) await advance(db,first+(tick-1)*hour+100);
    for(const row of await waitForTick(db,tick)) {
      checkDecision(row,tick);
      console.log(`PASS decision-resume pid=${process.pid} tick=${tick} goal=${row.goal} free=${row.free} stock=${row.external_data} active=${row.kit_saving} sales=${row.sales-row.baseline_sales} notices=${row.notices}`);
    }
  }
}
