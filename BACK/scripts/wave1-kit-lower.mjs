import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {kitAuctionFixture} from './wave1-kit-saving-cases.mjs';
import {advance,createProbe,rows,waitForTick} from './wave1-kit-restart-cases.mjs';
import {browserRun} from './copy-browser.mjs';

const hour=3600000;
async function observations(db) {
  const fixtures=(await db.query('SELECT * FROM kit_lower_observation ORDER BY free_before,stock_before')).rows;
  const live=await rows(db);
  assert.equal(live.length,3);
  assert.equal(fixtures.length,live.length);
  return fixtures.map(f=>({...f,...live.find(r=>r.lot===f.lot)}));
}
function checkStopped(row,ticks) {
  assert.deepEqual([Number(row.kit_goal),row.kit_saving,row.kit_used,row.nodes,row.notices,
    row.kit_reached_ms,Number(row.reserved_credits),row.free,row.sales,row.external_data,Number(row.next_bill)],
    [1800,false,false,0,1,row.reached,20,row.free_after,row.sales_after,
      Math.min(120,row.stock_after+ticks*10),Number(row.first_bill)+ticks*hour]);
}

export async function beforeStart(db,phase) {
  assert.ok(['lower-prepare','lower-resume'].includes(phase));
  if(phase==='lower-prepare') return;
  const before=await observations(db);
  for(const row of before) {
    assert.notEqual(process.pid,row.last_pid);
    checkStopped(row,0);
  }
  await advance(db,Number(before[0].first_bill)+hour+100);
  assert.deepEqual(await observations(db),before);
}

export async function checkPhase(ctx,phase) {
  const {db}=ctx;
  if(phase==='lower-prepare') {
    const {participant,sellAll,act,one}=await kitAuctionFixture(ctx);
    const cases=[];
    for(const [free,stock,sold] of [[1850,0,0],[1850,30,0],[1790,30,10]]) {
      const owner=await participant();
      cases.push({owner,lot:await sellAll(owner),free,stock,sold});
    }
    await createProbe(db);
    await db.query(`CREATE TABLE kit_lower_observation(lot uuid PRIMARY KEY, free_before int, stock_before int,
      free_after int,stock_after int,sales_after int,reached bigint)`);
    const first=Number((await one('SELECT floor(extract(epoch FROM(clock_timestamp()-epoch))*1000) AS ms FROM wave1_clock')).ms)+hour;
    for(const {owner,lot,free,stock,sold} of cases) {
      // Enabling the old goal sells the 3 initial units. Keep 20 credits reserved.
      await db.query('UPDATE corporations SET credits=$2 WHERE id=$1',[owner.id,free+20-3]);
      await db.query('UPDATE wave1_companies SET reserved_credits=20,external_data=3,next_bill=$2 WHERE corporation_id=$1',[owner.id,first]);
      await act(owner.token,'kit-save',{node:lot,amount:1920});
      // Set the gateway stock immediately before the POST, without a state read that settles the company.
      await db.query('UPDATE wave1_companies SET external_data=$2 WHERE corporation_id=$1',[owner.id,stock]);
      await db.query(`INSERT INTO kit_restart_probe SELECT $1,1800,$2,$3,count(*)::int FROM economy_transactions
        WHERE corporation_id=$4 AND type='GATEWAY_SALE'`,[lot,first,process.pid,owner.id]);
      const prior=(await rows(db)).find(r=>r.lot===lot);
      assert.deepEqual([prior.free,Number(prior.kit_goal),prior.kit_saving,prior.notices,prior.external_data],[free,1920,true,0,stock]);
      const saleRevenue=async()=>Number((await one(`SELECT coalesce(sum(amount),0) AS credits FROM economy_transactions
        WHERE corporation_id=$1 AND type='GATEWAY_SALE'`,[owner.id])).credits);
      const revenueBefore=await saleRevenue();
      const command={node:lot,amount:1800,requestId:randomUUID()};
      if(stock===0) {
        const receipt=await browserRun({origin:ctx.origin,token:owner.token,scenario:'kit-lower-goal'});
        assert.equal(receipt.action,'kit-save');command.requestId=receipt.requestId;
      } else await act(owner.token,'kit-save',command);
      const after=(await rows(db)).find(r=>r.lot===lot);
      assert.deepEqual([after.kit_saving,Number(after.kit_goal),after.notices],[false,1800,1]);
      assert.deepEqual([after.free,after.external_data,after.sales-prior.sales,(await saleRevenue())-revenueBefore],
        [free+sold,stock-sold,sold>0?1:0,sold]);
      assert.ok(after.kit_reached_ms!==null && Number(after.kit_reached_ms)<first);
      await act(owner.token,'kit-save',command); // Lost response: replay the same operation.
      await act(owner.token,'kit-save',{node:lot,amount:1800}); // Fresh request for an already reached goal.
      assert.deepEqual((await rows(db)).find(r=>r.lot===lot),after);
      await db.query('INSERT INTO kit_lower_observation VALUES($1,$2,$3,$4,$5,$6,$7)',
        [lot,free,stock,after.free,after.external_data,after.sales,after.kit_reached_ms]);
      console.log(`OBS lower freeBefore=${free} stockBefore=${stock} sold=${sold} freeAfter=${after.free} stockAfter=${after.external_data} newSales=${after.sales-prior.sales} notices=${after.notices} reached=${after.kit_reached_ms}`);
    }
    console.log(`PASS lower-prepare pid=${process.pid} exact sales, immediate notice and idempotent repeats`);
    return;
  }
  for(const ticks of [2,3]) {
    const first=Number((await rows(db))[0].first_bill);
    if(ticks===3) await advance(db,first+2*hour+100);
    await waitForTick(db,ticks);
    for(const r of await observations(db)) {
      checkStopped(r,ticks);
      console.log(`OBS lower restart pid=${process.pid} ticks=${ticks} stockBefore=${r.stock_before} free=${r.free} stock=${r.external_data} salesSinceCommand=${r.sales-r.baseline_sales} notices=${r.notices} reached=${r.kit_reached_ms}`);
    }
  }
  // The next acceptance suite creates its own probes on the same restored database.
  await db.query(`DROP TRIGGER kit_restart_record_notice ON wave1_auction_lots;
    DROP FUNCTION kit_restart_record_notice();
    DROP TABLE kit_lower_observation,kit_restart_notice_write,kit_restart_probe`);
  console.log('PASS lower-resume exact deficit sold on edit, one notification and three offline gateway ticks without reactivation');
}
