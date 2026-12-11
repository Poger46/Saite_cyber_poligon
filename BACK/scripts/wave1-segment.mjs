import assert from 'node:assert/strict';
import {browserRun} from './copy-browser.mjs';
import {waveActions} from './wave1-test-actions.mjs';
import {readSegment} from '../src/topology.mjs';

export async function checkSegment({db,request,company,invite,origin}) {
  const {me,one,jump,due,cmd}=waveActions(db,request);
  const alpha=await company('Альфа · Сегмент'), beta=await company('Бета · Сегмент'), gamma=await company('Гамма · Сегмент');
  const a=await invite(alpha,'segment_alpha','OWNER',true), b=await invite(beta,'segment_beta','OWNER',true);
  const peer=await invite(alpha,'segment_peer','MEMBER',true), spectator=await invite(alpha,'segment_member','MEMBER');
  const g=await invite(gamma,'segment_gamma','OWNER');
  const {gateway_id:gateway,gpu_id:gpu,storage_id:storage}=await one('SELECT gateway_id,gpu_id,storage_id FROM wave1_companies WHERE corporation_id=$1',[gamma.id]);
  // Place Gamma first in deterministic scan order on the disposable restore.
  await db.query("UPDATE nodes SET created_at=(SELECT min(created_at)-interval '1 second' FROM nodes) WHERE id=$1",[gateway]);
  const path='/wave1/gateways/'+gateway+'/segment';
  const denied=async token=>{
    const body=await request(path,null,token,404);
    assert.equal(body.error.code,'SEGMENT_UNAVAILABLE');
    assert.ok(!JSON.stringify(body).includes(storage));
  };
  await denied(a);await denied(b);
  const own=await request(path,null,g);
  assert.equal(own.expiresAt,null);
  assert.deepEqual(own.nodes.map(n=>n.id).sort(),[gpu,storage].sort());
  for(const [corp,token] of [[alpha,a],[beta,b]]) {
    await cmd(token,'discover');await jump(await due(corp));
    const map=(await me(token)).nodes;
    assert.deepEqual(map.filter(n=>n.corporation_id===gamma.id).map(n=>n.id).sort(),[gateway,gpu,storage].sort());
    await denied(token);
  }
  await cmd(a,'scan',{gateway});await jump(await due(alpha));
  await cmd(a,'play');
  for(const node of ['A1','D1','G1']) await cmd(a,'move',{node});
  await denied(a);
  const win=await cmd(a,'move',{node:'EXIT'});
  const player=(await me(a)).player.id;
  const wonAt=Number((await one("SELECT game_ms FROM wave1_training_events WHERE corporation_id=$1 AND kind='WIN'",[alpha.id])).game_ms);
  const expires=wonAt+30*60000;
  await request('/wave1/training',win,a);
  for(const token of [a,peer]) {
    const data=await request(path,null,token);
    assert.equal(data.expiresAt,expires);
    assert.deepEqual(data.nodes,own.nodes);
    assert.ok(data.nodes.every(n=>n.parent_node_id===gateway));
  }
  await denied(b);await denied(spectator);
  const browser=phase=>browserRun({origin,token:a,change:{token:b},scenario:'internal-segment',phase,attempt:{gateway,gpu,storage}});
  await browser('open');
  assert.ok(await readSegment(db,player,gateway,expires-1));
  assert.equal(await readSegment(db,player,gateway,expires),null);
  await jump(expires-20000);
  await browser('expiry');
  await denied(a);await denied(peer);await denied(b);
  for(const token of [a,b]) {
    const map=(await me(token)).nodes;
    assert.deepEqual(map.filter(n=>n.corporation_id===gamma.id).map(n=>n.id).sort(),[gateway,gpu,storage].sort());
  }
  console.log('PASS internal segment: two discoveries, only Alpha won; eligible Alpha members saw Gamma GPU and storage; Beta denied via URL and API; expiry WIN+1800000ms, final millisecond allowed, deadline denied, open page cleared, discovered topology remains on both maps');
}
