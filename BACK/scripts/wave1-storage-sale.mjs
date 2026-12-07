import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {waveActions} from './wave1-test-actions.mjs';

// Verify the currently published wave-one configuration. AT-63 itself is conditional.
export async function checkStorageSale({db,request,company,invite}) {
  const {me,one,access,deliver}=waveActions(db,request);
  const corp=await company('Проверка продажи');
  const director=await invite(corp,'sale_director','OWNER',true);
  await access(corp,director);
  await deliver(corp,director,3);
  const departed=await invite(corp,'sale_member','MEMBER',true);
  const player=(await me(departed)).player.id;
  const {payroll_version}= (await me(director)).corporation.members.find(m=>m.id===player);
  await request('/corporations/members/'+player+'/payroll',{version:payroll_version,hack_data_pct:100},director,200,'PATCH');
  await deliver(corp,departed,4);
  await request('/corporations/me/leave',{},departed);
  const {storage_id}=await one('SELECT storage_id FROM wave1_companies WHERE corporation_id=$1',[corp.id]);
  async function snapshot() {
    const [active,former]=await Promise.all([me(director),me(departed)]);
    assert.equal(former.corporation,null);
    const own=p=>p.personalHoldings.find(h=>h.storage_id===storage_id)?.units;
    const node=await one('SELECT status,corporation_id FROM nodes WHERE id=$1',[storage_id]);
    const {sales}=await one("SELECT count(*)::int AS sales FROM economy_transactions WHERE corporation_id=$1 AND type='SERVER_SALE'",[corp.id]);
    return {active:own(active),former:own(former),corporate:active.wave.storedData,occupied:active.wave.occupied,
      node,sales,credits:active.wave.credits,wallets:[active,former].map(p=>p.player.personalCredits)};
  }
  const before=await snapshot();
  assert.deepEqual([before.active,before.former,before.corporate,before.occupied,before.sales],[3,4,40,47,0]);
  assert.deepEqual(before.node,{status:'AVAILABLE',corporation_id:corp.id});
  for (const [path,body] of [
    ['/nodes',{name:'Второе хранилище',templateCode:'DATA',idempotencyKey:randomUUID()}],
    ['/nodes/'+storage_id+'/archive',{}],['/nodes/'+storage_id+'/sell',{}]
  ]) {
    assert.equal((await request(path,body,director,409)).error.code,'WAVE1_DEMO');
    assert.deepEqual(await snapshot(),before);
  }
  console.log('PASS configuration: second DATA node, archive and voluntary sale blocked (409 WAVE1_DEMO). Source AVAILABLE; 3 personal active + 4 personal former + 40 corporate = 47 occupied. Same node, owners, wallets and treasury; zero sales.');
  console.log('AT-63 N/A: destination capacity and successful relocation cannot be exercised in this configuration.');
}
