import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {hour,invoice,storageCycle} from '../src/recovery.mjs';

export async function checkStorageUpgrade({db,request,company,invite,origin,browserRun}) {
  const org=await company('Storage preview '+randomUUID());
  const token=await invite(org,'u'+randomUUID().replaceAll('-','').slice(0,20),'OWNER');
  const me=async()=>(await request('/me',null,token)).wave;
  const state=async()=>(await db.query(`SELECT c.credits,w.stored_data,w.next_storage,w.storage_id,ch.actions,
    (SELECT count(*)::int FROM economy_transactions WHERE corporation_id=c.id) AS entries,
    (SELECT count(*)::int FROM nodes WHERE corporation_id=c.id) AS nodes
    FROM corporations c JOIN wave1_companies w ON w.corporation_id=c.id
    JOIN corporation_memberships cm ON cm.corporation_id=c.id
    JOIN wave1_characters ch USING(player_id) WHERE c.id=$1`,[org.id])).rows[0];
  await me();
  for(const [count,credits,data] of [[1,480,23],[2,640,30]]) {
    if(count===2) {
      // A stopped secondary store, as after an auction transfer, still contributes to fleet price.
      const node=randomUUID();
      await db.query(`INSERT INTO nodes(id,corporation_id,owner_type,name,server_type,difficulty,parent_node_id,visibility)
        SELECT $2,$1,'PLAYER','QA storage','INFORMATION',1,gateway_id,'BEHIND_GATEWAY' FROM wave1_companies WHERE corporation_id=$1`,[org.id,node]);
      await db.query(`INSERT INTO wave1_meter(node_id,corporation_id,kind,due_ms)
        SELECT $2,$1,'storage',next_bill FROM wave1_companies WHERE corporation_id=$1`,[org.id,node]);
    }
    const before=await state();
    const upgrade=(await me()).recovery.storageUpgrade;
    assert.deepEqual(upgrade,{credits,data,current:{level:1,capacity:100,production:5,upkeep:4},
      next:{level:2,capacity:200,production:5,upkeep:8}});
    if(browserRun) {
      const {message}=await browserRun({scenario:'storage-upgrade',origin,token});
      for(const field of ['L1 → L2',`${credits} кр. и ${data} корпоративных данных`,
        '100 → 200 данных','5 → 5 данных за игровой час','4 → 8 кр. за игровой час работы'])
        assert.ok(message.includes(field),message);
    }
    assert.deepEqual((await me()).recovery.storageUpgrade,upgrade);
    assert.deepEqual(await state(),before);
    console.log(`PASS upgrade preview fleet ${count}: ${credits} credits, ${data} data; capacity 100/200, production 5/5, upkeep 4/8, repeated reads without spending`);
    if(browserRun) console.log('PASS upgrade card fleet '+count+': visible price and all three comparisons');
  }
  const before=await state();
  await db.query("UPDATE wave1_clock SET epoch=clock_timestamp()-$1::bigint*interval '1 millisecond'",[Number(before.next_storage)+100]);
  const wave=await me();
  const paid=await db.query("SELECT amount::text FROM economy_transactions WHERE entity_id=$1 AND type='NODE_UPKEEP'",[before.storage_id]);
  assert.deepEqual(paid.rows,[{amount:'-4'}]);
  assert.equal(wave.storedData,before.stored_data+5);
  // Exercise the proposed level on copies of the counters, using the release's real billing and production functions.
  const next=wave.recovery.storageUpgrade.next;
  const projected={mode:'accumulate',stored_data:195};
  assert.equal(storageCycle(projected,0,next.level).units,5);
  assert.equal(projected.stored_data,200);
  assert.equal(storageCycle(projected,0,next.level).units,0);
  assert.equal(invoice({kind:'storage',level:next.level,since:0,due:hour,accrued:0},hour),8);
  console.log('PASS upgrade hourly comparison: installed L1 invoice 4, production 5; projected L2 invoice 8, production 5, capacity 200');
}
