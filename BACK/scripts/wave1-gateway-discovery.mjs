import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {browserRun} from './copy-browser.mjs';
import {waveActions} from './wave1-test-actions.mjs';

export async function checkDiscovery({db,request,company,invite,origin}) {
  const {me,one,jump,due}=waveActions(db,request);
  const {ms}=await one("SELECT extract(epoch FROM (clock_timestamp()-epoch))*1000 AS ms FROM wave1_clock");
  await jump((Math.floor(Number(ms)/3600000)+1)*3600000+120000);
  const alpha=await company('Альфа QA'), beta=await company('Бета QA'), target=await company('Гамма QA');
  const a=await invite(alpha,'qa_scan_alpha','OWNER',true), b=await invite(beta,'qa_scan_beta','OWNER',true);
  const member=await invite(alpha,'qa_scan_member','MEMBER');
  const network=async corp=>Object.values(await one('SELECT gateway_id,gpu_id,storage_id FROM wave1_companies WHERE corporation_id=$1',[corp.id]));
  const ownA=await network(alpha), ownB=await network(beta), gamma=await network(target);
  const [foreign,gpu,storage]=gamma;
  await db.query('UPDATE nodes SET parent_node_id=$2 WHERE id=$1',[storage,gpu]);
  // Give the test target the earliest creation time without changing any restored discoveries.
  await db.query("UPDATE nodes SET created_at=(SELECT min(created_at)-interval '1 second' FROM nodes) WHERE id=$1",[foreign]);
  const before=await me(a), ids=state=>state.nodes.map(n=>n.id).sort();
  assert.deepEqual(ids(before),ownA.toSorted());assert.deepEqual(ids(await me(b)),ownB.toSorted());
  const command={action:'discover',version:before.wave.training.version};
  await request('/wave1/training',command,member,403);
  await request('/incidents',{targetNodeId:foreign,version:command.version},a,404);
  await request('/cli',{input:'connect '+foreign},b,404);

  async function advanceAfterPurchase() {
    let deadline;
    for(let i=0;i<240;i++) {
      const state=await one('SELECT state FROM wave1_training WHERE corporation_id=$1',[alpha.id]);
      if(state?.state.pendingGateway===foreign) { deadline=await due(alpha);break; }
      await delay(150);
    }
    assert.ok(deadline,'The map button must start a scan');
    await request('/wave1/training',command,a);
    const active=await me(a);
    assert.deepEqual(ids(active),ownA.toSorted());
    assert.equal(active.wave.externalData,before.wave.externalData-2);
    assert.equal(active.wave.training.actions,before.wave.training.actions-1);
    assert.ok(!JSON.stringify(active).includes(foreign));
    await jump(deadline-1000);
    const nearing=await me(a);
    assert.ok(nearing.wave.recovery.now<deadline);
    assert.deepEqual(ids(nearing),ownA.toSorted());
    await jump(deadline);
    assert.ok((await request('/cli',{input:'nodes'},a)).output.some(line=>line.startsWith(foreign)));
  }
  await Promise.all([browserRun({origin,token:a,change:{token:b},scenario:'gateway-discovery',attempt:{ownA,ownB,gamma}}),advanceAfterPurchase()]);
  const learned=await me(member);
  assert.deepEqual(ids(learned),[...ownA,...gamma].sort());
  assert.equal(learned.nodes.find(n=>n.id===storage).parent_node_id,gpu);
  assert.equal(learned.nodes.find(n=>n.id===storage).map_gateway_id,foreign);
  await request('/wave1/gateways/'+foreign+'/segment',null,a,404);
  await request('/cli',{input:'connect '+storage},a,404);
  assert.deepEqual(ids(await me(b)),ownB.toSorted());
  const events=await db.query("SELECT player_id FROM event_log WHERE event_type='gateway-discovery' ORDER BY player_id");
  const members=[before.player.id,(await me(member)).player.id];
  assert.deepEqual(events.rows.filter(e=>members.includes(e.player_id)).map(e=>e.player_id),members.sort());
  const betaPlayer=(await me(b)).player.id;
  assert.ok(!events.rows.some(e=>e.player_id===betaPlayer));
  await request('/wave1/training',command,a);
  assert.equal((await one('SELECT count(*)::int AS n FROM node_discoveries WHERE corporation_id=$1 AND node_id=$2',[alpha.id,foreign])).n,1);
  // Exhaust the pool in this copy and check that a refused scan costs nothing.
  await db.query("INSERT INTO node_discoveries(corporation_id,node_id) SELECT $1,id FROM nodes WHERE is_gateway AND visibility='PUBLIC' AND status='AVAILABLE' ON CONFLICT DO NOTHING",[alpha.id]);
  const full=(await me(a)).wave;
  const denied=await request('/wave1/training',{action:'discover',version:full.training.version},a,409);
  assert.equal(denied.error.code,'NO_UNKNOWN_GATEWAYS');
  const unchanged=(await me(a)).wave;
  assert.deepEqual([unchanged.externalData,unchanged.training.actions,unchanged.training.version],[full.externalData,full.training.actions,full.training.version]);
  console.log('PASS gateway discovery: Alpha and Beta own only; paid 1 action and 2 external once, no early reveal; Gamma only on Alpha map, search, terminal, SSE and reload; empty pool free');
}
