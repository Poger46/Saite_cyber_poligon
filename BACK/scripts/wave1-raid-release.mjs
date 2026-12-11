import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {waveActions} from './wave1-test-actions.mjs';
import {browserRun} from './copy-browser.mjs';
import {backdoorFleet} from '../src/wave1-training.mjs';

export async function checkRaidRelease({db,request,company,invite,restart,origin}) {
  const {view,one,jump,due,cmd}=waveActions(db,request);
  const alpha=await company('Альфа · выпуск'),gamma=await company('Гамма · выпуск');
  let credentials;
  let a=await invite(alpha,'release_alpha','OWNER',true,data=>{credentials=data;});
  const peer=await invite(alpha,'release_peer','MEMBER',true);
  const g=await invite(gamma,'release_gamma','OWNER',true);
  const {gateway_id:gateway}=await one('SELECT gateway_id FROM wave1_companies WHERE corporation_id=$1',[gamma.id]);
  await db.query("UPDATE nodes SET created_at=(SELECT min(created_at)-interval '1 second' FROM nodes) WHERE id=$1",[gateway]);
  await db.query('UPDATE wave1_companies SET external_data=120 WHERE corporation_id=$1',[alpha.id]);
  await request('/wave1/support',{requestId:randomUUID()},a);
  const fleet=async()=>(await view(a)).training.backdoors;
  const [{id:support}]=(await fleet()).supports;
  const browser=(token,action,fields={})=>browserRun({origin,token,scenario:'backdoor-control',attempt:{gateway,action,...fields}});
  const segment=(status=200)=>request('/wave1/gateways/'+gateway+'/segment',null,a,status);
  const raw=(body,who=a,status=200)=>request('/wave1/training',body,who,status);
  const power=action=>request('/wave1/recovery',{action,node:support,requestId:randomUUID()},a);
  const win=async()=>{
    await cmd(a,'play');
    for(const node of ['A1','D1','G1','EXIT']) await cmd(a,'move',{node});
    return segment();
  };
  await cmd(a,'discover');await jump(await due(alpha));
  await cmd(a,'scan',{gateway});await jump(await due(alpha));
  const first=await win();
  await jump(first.expiresAt-20000);
  await cmd(a,'install-backdoor',{gateway,support});
  assert.equal((await fleet()).supports[0].used,1);
  await jump(first.expiresAt+60000);
  assert.equal((await fleet()).supports[0].used,0);
  assert.equal((await fleet()).links.length,0);
  await win();await cmd(a,'install-backdoor',{gateway,support});
  const interrupted=await due(alpha);
  await power('stop-support');await power('start');await jump(interrupted);
  assert.equal((await fleet()).supports[0].used,0);
  assert.equal((await fleet()).links.length,0);

  const winning=await win();
  const seeded=[];
  for(let n=0;n<3;n++) {
    const target=await company('Проверка слота '+n);
    const link=randomUUID();
    await db.query('INSERT INTO wave1_backdoors(id,company,gateway,support,installed_ms) SELECT $1,$2,gateway_id,$3,$4 FROM wave1_companies WHERE corporation_id=$5',
      [link,alpha.id,support,n,target.id]);
    seeded.push(link);
  }
  const t=(await view(a)).training;
  const install={action:'install-backdoor',gateway,support,version:t.version};
  const attempts=await Promise.all([a,peer].map(token=>raw(install,token,[200,409])));
  assert.equal(attempts.filter(result=>!result.error).length,1);
  assert.equal((await fleet()).supports[0].used,4);
  await jump(await due(alpha));
  const full=await fleet();
  assert.equal(full.supports[0].used,4);assert.equal(full.links.length,4);
  const link=full.links.find(l=>l.gateway===gateway).id;
  // The actual stored links are evaluated with just enough spare capacity for two.
  const budget=await backdoorFleet(db,{corporation_id:alpha.id,online:true},[
    {kind:'gpu',since:0,level:1},{id:support,kind:'support',since:0,level:1},
    ...Array.from({length:8},()=>({kind:'storage',since:0,level:1})),{kind:'support',since:0,level:1}
  ],{});
  assert.deepEqual(budget.links.filter(l=>l.active).map(l=>l.id),seeded.slice(0,2));
  assert.equal(budget.free,1);
  assert.equal(budget.supports[0].used,4);
  const beforeRelease=(await view(a)).training.actions;
  const release=await browser(a,'release-backdoor',{link:seeded[0]});
  assert.deepEqual(await raw(release.command),release.result);
  assert.equal((await view(a)).training.actions,beforeRelease-1);
  assert.equal((await fleet()).supports[0].used,3);
  assert.equal((await raw({action:'release-backdoor',link},g,409)).error.code,'BACKDOOR_UNAVAILABLE');
  await request('/auth/logout',{},a);
  await restart();
  a=(await request('/auth/login',credentials)).accessToken;
  await jump(winning.expiresAt);
  await segment(404);
  await browser(a,'enter-backdoor');await segment();
  assert.equal((await fleet()).links.find(l=>l.id===link).active,true);
  await db.query("UPDATE nodes SET status='ARCHIVED' WHERE id=$1",[gateway]);
  assert.equal((await fleet()).links.find(l=>l.id===link).active,false);
  assert.equal((await fleet()).supports[0].used,3);
  await segment(404);
  await db.query("UPDATE nodes SET status='AVAILABLE' WHERE id=$1",[gateway]);
  await segment(404);await browser(a,'enter-backdoor');const access=await segment();
  const scan=await browser(g,'scan-network');await jump(scan.result.due);
  // The game session expires first; Gamma then starts removing the detected link.
  await jump(access.expiresAt);await segment(404);
  const removal=await browser(g,'remove-backdoor');
  await cmd(a,'enter-backdoor',{gateway});await segment();
  await jump(removal.result.due);await segment(404);
  assert.equal((await fleet()).supports[0].used,2);
  assert.equal((await raw({action:'enter-backdoor',gateway,version:(await view(a)).training.version},a,409)).error.code,'BACKDOOR_UNAVAILABLE');

  await win();await browser(a,'install-backdoor');await jump(await due(alpha));
  const installed=(await fleet()).links.find(l=>l.gateway===gateway);
  assert.ok(installed.active);
  const expiry=(await segment()).expiresAt;
  const again=await browser(g,'scan-network');await jump(again.result.due);
  await jump(expiry);await segment(404);
  const second=await browser(g,'remove-backdoor');
  const version=(await view(a)).training.version;
  await jump(second.result.due);
  assert.equal((await raw({action:'enter-backdoor',gateway,version},a,409)).error.code,'BACKDOOR_UNAVAILABLE');
  await segment(404);
  assert.deepEqual(await raw(second.command,g),second.result);
  assert.equal((await fleet()).supports[0].used,2);
  console.log('PASS raid release: installation interrupted twice, contested last slot, ordered power suspension, owner removal once, logout/restart, target loss, both entry/removal orders, browser map and defender controls');
}
