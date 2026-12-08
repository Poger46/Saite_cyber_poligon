import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {kitAuctionFixture} from './wave1-kit-saving-cases.mjs';

const hour=3600000;
export const advance=(db,ms)=>db.query("UPDATE wave1_clock SET epoch=clock_timestamp()-$1::bigint*interval '1 millisecond'",[ms]);
export async function rows(db) {
  return (await db.query(`SELECT t.lot,t.goal,t.first_bill,t.last_pid,t.baseline_sales,
      (c.credits-w.reserved_credits)::int AS free,w.external_data,w.next_bill,w.reserved_credits,
      l.kit_goal,l.kit_saving,l.kit_reached_ms,l.kit_used,
      (SELECT count(*)::int FROM wave1_meter WHERE corporation_id=c.id) AS nodes,
      (SELECT count(*)::int FROM economy_transactions WHERE corporation_id=c.id AND type='GATEWAY_SALE') AS sales,
      (SELECT count(*)::int FROM kit_restart_notice_write WHERE lot=l.id) AS notices
    FROM kit_restart_probe t JOIN wave1_auction_lots l ON l.id=t.lot
    JOIN corporations c ON c.id=l.corporation_id JOIN wave1_companies w ON w.corporation_id=c.id ORDER BY t.goal,t.lot`)).rows;
}
export async function createProbe(db) {
  await db.query(`CREATE TABLE kit_restart_probe (lot uuid PRIMARY KEY,goal int,first_bill bigint,last_pid int,baseline_sales int);
      CREATE TABLE kit_restart_notice_write (lot uuid,at_ms bigint);
      CREATE FUNCTION kit_restart_record_notice() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN INSERT INTO kit_restart_notice_write VALUES(NEW.id,NEW.kit_reached_ms); RETURN NEW; END $$;
      CREATE TRIGGER kit_restart_record_notice AFTER UPDATE OF kit_reached_ms ON wave1_auction_lots
      FOR EACH ROW WHEN (NEW.kit_reached_ms IS NOT NULL) EXECUTE FUNCTION kit_restart_record_notice()`);
}
function verify(row,missing,stock,sales,notices,ticks) {
  assert.deepEqual([row.free,row.external_data,row.sales-row.baseline_sales,row.notices,row.kit_saving,
    row.kit_used,row.nodes,Number(row.reserved_credits),Number(row.kit_goal),Number(row.next_bill)],
    [row.goal-missing,stock,sales,notices,notices===0,false,0,20,row.goal,Number(row.first_bill)+ticks*hour]);
  assert.equal(row.kit_reached_ms,notices?String(Number(row.first_bill)+hour):null);
}

// This runs before importing the application, after the previous server has exited.
export async function beforeStart(db,phase) {
  assert.ok(['prepare','resume','stopped'].includes(phase));
  if(phase==='prepare') return;
  const saved=await rows(db);
  assert.deepEqual(saved.map(r=>r.goal),[1800,1920]);
  for(const row of saved) {
    assert.notEqual(row.last_pid,process.pid);
    if(phase==='resume') verify(row,15,0,1,0,0);
    else verify(row,0,5,3,1,2);
  }
  const elapsed=phase==='resume'?0:3*hour;
  await advance(db,Number(saved[0].first_bill)+elapsed+100);
  assert.deepEqual(await rows(db),saved,'clock advance alone must not settle the copy');
}

export async function waitForTick(db,ticks) {
  const end=Date.now()+30000;
  do {
    const current=await rows(db);
    if(current.every(r=>Number(r.next_bill)>=Number(r.first_bill)+ticks*hour)) return current;
    await delay(200);
  } while(Date.now()<end);
  assert.fail('Copy scheduler did not process the expected gateway ticks');
}

export async function checkPhase(ctx,phase) {
  const {db}=ctx;
  if(phase==='prepare') {
    const {participant,sellAll,act,one}=await kitAuctionFixture(ctx);
    const lots=[];
    for(const goal of [1800,1920]) {
      const seller=await participant();
      lots.push({seller,goal,lot:await sellAll(seller)});
    }
    await createProbe(db);
    const first=Number((await one('SELECT floor(extract(epoch FROM(clock_timestamp()-epoch))*1000) AS ms FROM wave1_clock')).ms)+hour;
    for(const {seller,goal,lot} of lots) {
      await db.query('UPDATE corporations SET credits=$2 WHERE id=$1',[seller.id,goal-18+20]);
      await db.query('UPDATE wave1_companies SET next_bill=$2,external_data=3,reserved_credits=20 WHERE corporation_id=$1',[seller.id,first]);
      await db.query(`INSERT INTO kit_restart_probe SELECT $1,$2,$3,$4,count(*)::int FROM economy_transactions
        WHERE corporation_id=$5 AND type='GATEWAY_SALE'`,[lot,goal,first,process.pid,seller.id]);
      await act(seller.token,'kit-save',{node:lot,amount:goal});
    }
    for(const row of await rows(db)) verify(row,15,0,1,0,0);
  } else if(phase==='resume') {
    const partial=await waitForTick(db,1);
    for(const row of partial) verify(row,5,0,2,0,1);
    await advance(db,Number(partial[0].first_bill)+hour+100);
    for(const row of await waitForTick(db,2)) verify(row,0,5,3,1,2);
    await db.query('UPDATE kit_restart_probe SET last_pid=$1',[process.pid]);
  } else {
    const after=await waitForTick(db,4);
    for(const row of after) verify(row,0,25,3,1,4);
    // A lower free balance must not re-arm an already completed plan.
    await db.query(`UPDATE corporations c SET credits=credits-1 FROM wave1_auction_lots l
      JOIN kit_restart_probe t ON t.lot=l.id WHERE c.id=l.corporation_id`);
    await advance(db,Number(after[0].first_bill)+4*hour+100);
    for(const row of await waitForTick(db,5)) verify(row,1,35,3,1,5);
  }
  for(const row of await rows(db)) {
    console.log(`PASS kit restart ${phase} pid=${process.pid} goal=${row.goal} free=${row.free} stock=${row.external_data} sales=${row.sales-row.baseline_sales} noticeWrites=${row.notices} reachedAt=${row.kit_reached_ms} nodes=${row.nodes}`);
  }
}
