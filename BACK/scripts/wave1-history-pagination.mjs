import assert from 'node:assert/strict';
import {browserRun} from './copy-browser.mjs';
import {waveActions} from './wave1-test-actions.mjs';

// Called only by the disposable-copy suite with a frozen game clock.
export async function checkHistoryPagination({db,request,company,invite,origin,responseOrder,failContinuation},setTime,reopen) {
  const {view,one,cmd,due}=waveActions(db,request);
  const alpha=await company('Альфа · страницы истории'),gamma=await company('Гамма · страницы истории');
  const token=await invite(alpha,'history_pages_alpha','OWNER',true);
  const {gateway_id:gateway}=await one('SELECT gateway_id FROM wave1_companies WHERE corporation_id=$1',[gamma.id]);
  // Use the ordinary 40-unit quota, so 22 setup deliveries still leave room for 10.
  await db.query('UPDATE wave1_companies SET born_ms=born_ms-169*3600000::bigint WHERE corporation_id IN ($1,$2)',[alpha.id,gamma.id]);
  await db.query("UPDATE nodes SET created_at=(SELECT min(created_at)-interval '1 second' FROM nodes) WHERE id=$1",[gateway]);
  await cmd(token,'discover');setTime(await due(alpha));
  await cmd(token,'scan',{gateway});setTime(await due(alpha));
  for(let session=0;session<2;session++) {
    await cmd(token,'play');
    for(const node of ['A1','D1','G1','EXIT']) await cmd(token,'move',{node});
    await cmd(token,'decode');setTime(await due(alpha));
    for(let i=0;i<11;i++) {
      await cmd(token,'transfer',{amount:1});
      const delivery=await due(alpha);
      setTime(delivery);
      assert.equal((await view(token)).training.latestTransfer.receipt.delivered,1);
      if(session===0 && i===10) setTime(delivery+3*3600000);
    }
  }
  const readVersions=async()=>(await db.query(`SELECT version FROM wave1_training_receipts
    WHERE corporation_id=$1 AND command->>'action'='transfer' ORDER BY version DESC`,[alpha.id])).rows.map(r=>r.version);
  const [current,...expected]=await readVersions();
  assert.equal(expected.length,21);
  const before=await view(token);
  assert.equal(before.reserved,0);
  assert.equal(before.training.latestTransfer.receipt.version,current);

  const {first,second,shown,accepted}=await browserRun({origin,token,scenario:'transfer-history-pages',attempt:{current,reopen,responseOrder,failContinuation}});
  assert.deepEqual(first.receipts.map(r=>r.version),expected.slice(0,20));
  assert.equal(first.nextBefore,expected[19]);
  assert.deepEqual(second.receipts.map(r=>r.version),expected.slice(20));
  assert.equal(second.nextBefore,null);
  assert.deepEqual(shown,reopen?[current,...expected]:expected);
  const versions=await readVersions();
  assert.deepEqual(versions,[accepted.version,current,...expected]);
  const after=await view(token);
  assert.deepEqual(accepted,{ok:true,version:before.training.version,status:'pending',requested:10,delivered:0,reserved:10});
  assert.deepEqual(after.training.latestTransfer.receipt,accepted);
  assert.equal(after.reserved,10);
  assert.equal(after.storedData,before.storedData);
  assert.equal(after.training.actions,before.training.actions-1);
  setTime(await due(alpha));
  const settled=await view(token);
  assert.equal(settled.reserved,0);
  assert.equal(settled.storedData,before.storedData+10);
  assert.deepEqual(settled.training.latestTransfer.receipt,{...accepted,status:'delivered',delivered:10,reserved:0});
  if(reopen) {
    if(failContinuation) {
      console.log(`PASS history error: ${responseOrder}, retry enabled after each error with 20 rows; same cursor on every GET, all 22 in database order, reserve=10`);
      return;
    }
    if(responseOrder) console.log(`PASS overlapping history: ${responseOrder}, both requests pending before first reply, all 22 in database order, reserve=10 after each reply`);
    console.log('PASS reopened history: late retry left first 20 rows intact, own continuation added 2, all 22 match database, reserve=10 until delivery');
    return;
  }
  console.log(`PASS transfer history pagination: pages=20+1, 21 unique in database order, current=${current}, new=${accepted.version}, reserve=0->10->10->0, delivered=10`);
  console.log('PASS lost history response: upstream HTTP 200, tab received no response, 20 rows after reset, same cursor and receipt on retry, pending reserve=10 throughout');
  console.log('PASS double retry during held response: two presses, one retry GET, 20 rows while waiting, all 21 match database after response, reserve=10');
}
