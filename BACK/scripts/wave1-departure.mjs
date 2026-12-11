import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {waveActions} from './wave1-test-actions.mjs';

export async function checkDeparture({db,request,company,invite,origin}) {
  const excluded=process.argv.includes('--exclude'), after=process.argv.includes('--after');
  const {me,view,one,jump,due,cmd,access,deliver}=waveActions(db,request);
  const source=await company('Тест · Хром'), dest=await company('Тест · Неон'), next=await company('Тест · Контур');
  const manager=await invite(next,'qa_kontur_dir_1207','OWNER');
  const victim=await invite(source,'qa_chrome_dir_1207','OWNER');
  const director=await invite(dest,'qa_neon_dir_1207','OWNER');
  const runner=await invite(dest,'qa_neon_run_1207','MEMBER',true);
  const player=(await me(runner)).player.id;
  await request('/wave1/storage-mode',{mode:'monetize'},director);
  const {gateway_id,next_bill}=await one('SELECT gateway_id,next_bill FROM wave1_companies WHERE corporation_id=$1',[source.id]);
  await jump(Number(next_bill)+48*3600000);
  const member=(await me(director)).corporation.members.find(m=>m.id===player);
  await request('/corporations/members/'+player+'/payroll',{version:member.payroll_version,hack_data_pct:100},director,200,'PATCH');
  // This scenario starts with a previously discovered target.
  await db.query('INSERT INTO node_discoveries(corporation_id,node_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[dest.id,gateway_id]);
  await request('/incidents',{targetNodeId:gateway_id,version:(await view(runner)).training.version},runner);
  await jump(await due(dest));
  await access(dest,runner);
  if(process.argv.includes('--exit-sale')) {
    await deliver(dest,runner,4);
    await checkExitSale({db,request,me,one,runner,director,dest,player,origin});
    return;
  }
  if(!after) await deliver(dest,runner,2); // Already-owned data must survive cancellation.
  const owned=async()=>one(`SELECT coalesce(sum(remaining),0)::int AS units,count(*)::int AS events FROM wave1_training_events
    WHERE player_id=$1 AND corporation_id=$2 AND source_id=$3 AND kind='TRANSFER'`,[player,dest.id,source.id]);
  const before=await view(runner), from=await view(victim), wallet=(await me(runner)).player.personalCredits;
  const initial=await owned();
  assert.equal(initial.units,after?0:2);
  const command=await cmd(runner,'transfer',{amount:4});
  const reserved=await view(director), deadline=await due(dest);
  assert.deepEqual([reserved.reserved,reserved.training.allowance],[4,before.training.allowance-4]);
  if(after) await jump(deadline);
  // When due, the roster command must settle the raid even without a prior profile read.
  if(excluded) await request('/corporations/me/members/'+player,{action:'REMOVE'},director,200,'PATCH');
  else await request('/corporations/me/leave',{},runner);
  const delta=after?4:0;
  async function verify() {
    const dst=await view(director),src=await view(victim);
    assert.deepEqual([dst.reserved,dst.training.allowance,dst.occupied,dst.storedData],
      [0,before.training.allowance-delta,before.occupied+delta,before.storedData]);
    assert.equal(src.occupied,from.occupied-delta);
    assert.deepEqual(await owned(),{units:initial.units+delta,events:initial.events+Number(after)});
  }
  await verify();
  if(!after) await jump(deadline);
  const replay=await request('/wave1/training',command,runner,403);
  assert.equal(replay.error.code,'MEMBERSHIP_REQUIRED');
  await verify();
  const former=await me(runner);
  assert.equal(former.player.personalCredits,wallet);
  assert.equal(former.corporation,null);
  assert.equal(former.nodes.filter(n=>n.corporation_id===dest.id&&!n.is_gateway).length,0);
  const {storage_id}=await one('SELECT storage_id FROM wave1_companies WHERE corporation_id=$1',[dest.id]);
  assert.equal(former.wave,undefined);
  const qty=initial.units+delta;
  const entry=former.personalHoldings.find(h=>h.storage_id===storage_id);
  assert.deepEqual([entry.units,entry.online,entry.frozen,entry.company_name],[qty,true,false,dest.name]);
  const path='/wave1/personal-data', operation=excluded?'give':'sell';
  const data={storageId:storage_id,units:qty,operation,requestId:randomUUID()};
  assert.equal((await request(path,data,manager,409)).error.code,'PERSONAL_STOCK');
  assert.equal((await request(path,{...data,units:qty+1},runner,409)).error.code,'PERSONAL_STOCK');
  // Simulate the freeze only in this isolated test database.
  await db.query('UPDATE wave1_companies SET storage_frozen=true WHERE corporation_id=$1',[dest.id]);
  assert.equal((await me(runner)).personalHoldings.find(h=>h.storage_id===storage_id).frozen,true);
  assert.equal((await request(path,data,runner,409)).error.code,'STORAGE_UNAVAILABLE');
  await db.query('UPDATE wave1_companies SET storage_frozen=false WHERE corporation_id=$1',[dest.id]);
  let browser,page;
  if(origin && process.env.WAVE1_BROWSER_DRIVER) {
    const {chromium}=createRequire(import.meta.url)(process.env.WAVE1_BROWSER_DRIVER);
    browser=await chromium.launch({executablePath:process.env.WAVE1_BROWSER_EXE,headless:true});
    page=await browser.newPage();
    await page.addInitScript(t=>localStorage.setItem('hvdToken',t),runner);
    await page.goto(origin);
    await page.locator('[data-tab="profile"]').click();
    await page.locator('#personalHoldings').getByText('Ваши данные: '+qty,{exact:false}).waitFor();
  }
  async function join() {
    const invitation=await request('/corporations/invitations',{playerName:'qa_neon_run_1207'},manager,201);
    const accept='/corporations/invitations/'+invitation.id+'/accept';
    await request(accept,{},director,404);
    if(page) {
      await page.reload();
      await page.locator('[data-tab="corporation"]').click();
      const response=page.waitForResponse(r=>r.url().endsWith(accept));
      await page.locator('[data-action="accept-invite"][data-id="'+invitation.id+'"]').click();
      assert.equal((await response).status(),200);
      await request(accept,{},runner);
    } else await Promise.all([request(accept,{},runner),request(accept,{},runner)]);
    const profile=await me(runner);
    assert.deepEqual([profile.corporation.id,profile.corporation.role,profile.wave.training.netrunner],[next.id,'MEMBER',false]);
    assert.ok(!profile.nodes.some(n=>n.corporation_id===dest.id&&!n.is_gateway));
    return profile;
  }
  async function dispose() {
    const stocked=await view(director), money=(await me(runner)).player.personalCredits;
    let a,b;
    if(page) {
      await page.locator('[data-tab="profile"]').click();
      const response=page.waitForResponse(r=>r.url().endsWith(path));
      await page.locator('[data-action="holding-'+operation+'"][data-id="'+storage_id+'"]').click();
      const received=await response;
      assert.equal(received.status(),200);
      data.requestId=received.request().postDataJSON().requestId;
      a=await received.json();b=await request(path,data,runner);
    } else [a,b]=await Promise.all([request(path,data,runner),request(path,data,runner)]);
    assert.deepEqual(a,b);
    assert.equal(a.credits,operation==='sell'?qty*4:0);
    const current=await view(director), self=await me(runner);
    assert.equal(BigInt(self.player.personalCredits)-BigInt(money),BigInt(a.credits));
    assert.deepEqual([current.storedData-stocked.storedData,current.occupied-stocked.occupied],
      operation==='sell'?[0,-qty]:[qty,0]);
    assert.ok(!self.personalHoldings.some(h=>h.storage_id===storage_id));
    assert.equal((await owned()).units,0);
    assert.equal((await request(path,{...data,units:qty+1},runner,409)).error.code,'REQUEST_CONFLICT');
    assert.equal((await one('SELECT count(*)::int AS n FROM wave1_personal_disposals WHERE player_id=$1 AND request_id=$2',[player,data.requestId])).n,1);
  }
  try { if(excluded || !after) {
    const joined=await join();
    assert.equal(joined.personalHoldings.find(h=>h.storage_id===storage_id).units,qty);
    assert.equal(joined.wave.training.personalData,0);
    const newStock=joined.wave.occupied;
    await dispose();
    assert.equal((await view(runner)).occupied,newStock);
  } else {
    await dispose();
    await join();
  } } finally {if(browser) await browser.close();}
  console.log('PASS '+(excluded?'excluded':'left')+' '+(after?'after':'before')+': victim -'+delta+
    ', old stock '+qty+', quota '+before.training.allowance+' -> '+reserved.training.allowance+' -> '+(before.training.allowance-delta)+
    ', '+operation+' '+qty+', wallet +'+(operation==='sell'?qty*4:0)+', replay once, joined Kontur, old map hidden.');
}

async function checkExitSale({db,request,me,one,runner,director,dest,player,origin}) {
  const choice=process.argv.includes('--market')?'sell':'company_sale';
  const path='/corporations/me/leave', initial=await me(runner);
  const stock=initial.personalHoldings.find(h=>h.corporation_id===dest.id);
  assert.equal(stock.units,4);
  const body={choice,membershipId:initial.corporation.membershipId,units:4,requestId:randomUUID()};
  const wallet=BigInt(initial.player.personalCredits);
  const funds=BigInt(initial.corporation.credits);
  assert.equal((await request(path,{...body,units:3},runner,409)).error.code,'STOCK_CHANGED');
  assert.equal((await request('/wave1/personal-data',{operation:'company_sale',storageId:stock.storage_id,
    units:4,requestId:randomUUID()},runner,400)).error.code,'INVALID_DISPOSAL');
  await db.query('UPDATE corporations SET credits=15 WHERE id=$1',[dest.id]);
  assert.equal((await request(path,{...body,choice:'company_sale'},runner,409)).error.code,'TREASURY_INSUFFICIENT');
  const retained=await me(runner);
  assert.equal(retained.corporation.membershipId,body.membershipId);
  assert.equal(retained.personalHoldings.find(h=>h.storage_id===stock.storage_id).units,4);
  assert.equal(BigInt(retained.player.personalCredits),wallet);
  assert.equal(retained.wave.training.actions,initial.wave.training.actions);
  await db.query('UPDATE corporations SET credits=$2 WHERE id=$1',[dest.id,funds.toString()]);
  let sale;
  if(origin && process.env.WAVE1_BROWSER_DRIVER) {
    const {chromium}=createRequire(import.meta.url)(process.env.WAVE1_BROWSER_DRIVER);
    const browser=await chromium.launch({executablePath:process.env.WAVE1_BROWSER_EXE,headless:true});
    try {
      const page=await browser.newPage();
      await page.addInitScript(t=>localStorage.setItem('hvdToken',t),runner);
      await page.goto(origin);
      await page.locator('[data-tab="corporation"]').click();
      const leave=page.getByRole('button',{name:'Выйти из корпорации'});
      await leave.click();
      await page.getByRole('button',{name:'Отмена',exact:true}).click();
      assert.equal((await me(runner)).corporation.membershipId,body.membershipId);
      await leave.click();
      const dialog=page.getByRole('dialog');
      await dialog.getByRole('button',{name:'Продать компании за 16 и выйти'}).waitFor();
      await dialog.getByRole('button',{name:'Продать на рынке за 16 и выйти'}).waitFor();
      const response=page.waitForResponse(r=>r.url().endsWith(path));
      await dialog.locator('[value="'+choice+'"]').click();
      const http=await response;
      assert.equal(http.status(),200);
      body.requestId=http.request().postDataJSON().requestId;
      sale=await http.json();
    } finally { await browser.close(); }
  } else {
    const [a,b]=await Promise.all([request(path,body,runner),request(path,body,runner)]);
    assert.deepEqual(a,b);
    sale=a;
  }
  assert.equal(sale.sale.credits,16);
  assert.deepEqual(await request(path,body,runner),sale);
  assert.equal((await request(path,{...body,choice:'keep'},runner,409)).error.code,'REQUEST_CONFLICT');
  const former=await me(runner), remaining=await me(director), corp=choice==='company_sale';
  assert.equal(former.corporation,null);
  assert.equal(BigInt(former.player.personalCredits),wallet+16n);
  assert.ok(!former.personalHoldings.some(h=>h.storage_id===stock.storage_id));
  assert.equal(BigInt(remaining.corporation.credits),funds-(corp?16n:0n));
  assert.equal(remaining.wave.occupied-initial.wave.occupied,corp?0:-4);
  assert.equal(remaining.wave.storedData-initial.wave.storedData,corp?4:0);
  const character=await one('SELECT actions FROM wave1_characters WHERE player_id=$1',[player]);
  assert.equal(character.actions,initial.wave.training.actions-1);
  console.log('PASS exit '+choice+': 4 units, wallet +16, treasury '+(corp?'-16':'unchanged')+
    ', occupied '+(corp?'unchanged':'-4')+', 1 action; insufficient funds and stale quote rolled back; replay paid once.');
}
