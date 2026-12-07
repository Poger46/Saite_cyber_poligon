import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {waveActions} from './wave1-test-actions.mjs';

export async function checkPartial({db,request,company,invite,origin}) {
  const hour=3600000;
  const alpha=await company('Приёмник'), beta=await company('Соперник');
  const a=await invite(alpha,'partial_owner','OWNER',true);
  await invite(alpha,'partial_member','MEMBER');
  const b=await invite(beta,'partial_rival','OWNER',true);
  const {me,view,one,jump,due,cmd,access,deliver}=waveActions(db,request);
  const actor=(await me(a)).player.id;
  async function setRate(rate) {
    const {payroll_version:version}=await one("SELECT payroll_version FROM corporation_memberships WHERE player_id=$1 AND status='ACTIVE'",[actor]);
    await request('/corporations/members/'+actor+'/payroll',{version,hack_data_pct:rate},a,200,'PATCH');
  }
  async function totals() {
    return one(`SELECT count(*)::int AS events,coalesce(sum(amount),0)::int AS amount,coalesce(sum(personal),0)::int AS personal
      FROM wave1_training_events WHERE corporation_id=$1 AND kind='TRANSFER'`,[alpha.id]);
  }
  await setRate(25);
  await request('/wave1/storage-mode',{mode:'monetize'},b);
  const bill=Number((await one('SELECT next_bill FROM wave1_companies WHERE corporation_id=$1',[alpha.id])).next_bill);
  await jump(bill+9*hour+3000);
  assert.equal((await view(a)).occupied,90);
  await access(beta,b);
  await access(alpha,a);
  await deliver(alpha,a,4);
  await deliver(beta,b,10);
  await deliver(beta,b,2);
  const before=await view(a);
  assert.deepEqual([before.occupied,before.training.availableStock,before.training.allowance],[94,14,26]);
  const wallets=async()=>{const p=await me(a);return [p.wave.credits,p.player.personalCredits];};
  const money=await wallets();
  if (process.env.WAVE1_BROWSER_DRIVER) {
    const {chromium}=createRequire(import.meta.url)(process.env.WAVE1_BROWSER_DRIVER);
    const browser=await chromium.launch({executablePath:process.env.WAVE1_BROWSER_EXE,headless:true});
    try {
      const page=await browser.newPage();
      await page.addInitScript(token=>localStorage.setItem('hvdToken',token),a);
      await page.goto(origin);
      const send=page.locator('#trainingRaid [data-command="transfer"]'), select=page.locator('#trainingRequest');
      await send.waitFor();
      assert.equal(await select.inputValue(),'10');
      assert.match(await send.innerText(),/до 6 ед/);
      await select.selectOption('3');
      assert.match(await send.innerText(),/до 3 ед/);
      console.log('PASS Edge: request 10 previews 6; request 3 previews 3.');
    } finally {await browser.close();}
  }
  // Both companies target the same inventory. Only the game clock is manipulated.
  await cmd(b,'transfer',{amount:10});
  const rivalDue=await due(beta);
  await jump(rivalDue-90000);
  const actions=(await view(a)).training.actions;
  const partial=await cmd(a,'transfer',{amount:10});
  let wave=await view(a);
  assert.deepEqual([wave.reserved,wave.occupied,wave.training.allowance,wave.training.actions],[6,94,20,actions-1]);
  const finish=await due(alpha);
  assert.ok(rivalDue<finish);
  // Neither player checks the earlier delivery; the later company opens its page first.
  await jump(finish);
  wave=await view(a);
  assert.deepEqual([wave.reserved,wave.occupied,wave.storedData-before.storedData,wave.training.personalData-before.training.personalData,
    wave.training.allowance,wave.training.availableStock],[0,98,3,1,22,0]);
  assert.match(wave.training.message,/Доставлено 4 из 10/);
  assert.deepEqual(await totals(),{events:2,amount:8,personal:2});
  assert.deepEqual(await wallets(),money);
  await request('/wave1/training',partial,a);
  assert.deepEqual(await totals(),{events:2,amount:8,personal:2});
  console.log('PASS requested 10, reserved 6, rival took 10 of 14 first, delivered 4 = 1 personal + 3 corporate; free space 2, available quota 22; replay unchanged.');

  await jump(bill+10*hour+3000);
  await access(alpha,a);
  await setRate(100);
  const full=await view(a);
  assert.deepEqual([full.occupied,full.training.availableStock],[100,5]);
  const denial=await request('/wave1/training',{action:'transfer',version:full.training.version,amount:10},a,409);
  assert.equal(denial.error.code,'TRANSFER_UNAVAILABLE');
  wave=await view(a);
  assert.deepEqual([wave.training.actions,wave.reserved,wave.training.allowance,wave.training.version],
    [full.training.actions,0,full.training.allowance,full.training.version]);
  console.log('PASS full storage, 100% rate and available target: request rejected, no action or quota spent.');

  await request('/wave1/storage-mode',{mode:'monetize'},a);
  const cycle=Number((await one('SELECT next_storage FROM wave1_companies WHERE corporation_id=$1',[alpha.id])).next_storage);
  await jump(cycle);
  await access(alpha,a);
  await access(beta,b);
  await deliver(alpha,a,2);
  const start=await view(a), logs=await totals(), initialMoney=await wallets();
  assert.deepEqual([start.occupied,start.training.availableStock],[97,8]);
  await cmd(b,'transfer',{amount:8});
  const earlier=await due(beta);
  await jump(earlier-90000);
  const empty=await cmd(a,'transfer',{amount:10});
  const pending=await view(a);
  assert.deepEqual([pending.reserved,pending.training.allowance],[3,start.training.allowance-3]);
  await jump(await due(alpha));
  const [x,y]=await Promise.all([view(a),view(b)]);
  assert.deepEqual([x.training.availableStock,y.training.availableStock,x.reserved,x.occupied,x.training.personalData,x.storedData,x.training.allowance],
    [0,0,0,start.occupied,start.training.personalData,start.storedData,start.training.allowance]);
  assert.match(x.training.message,/запас цели исчерпан/i);
  await request('/wave1/training',empty,a);
  assert.deepEqual(await totals(),{...logs,events:logs.events+1});
  assert.deepEqual(await wallets(),initialMoney);
  console.log('PASS emptied source: 0 delivered, all 3 places and quota released, wallets unchanged, one zero-result event on replay.');
}
