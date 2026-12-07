import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {depositCorporate,withdraw} from '../src/storage-lots.mjs';

export async function checkApprovalQueue({db,request,company,invite,origin}) {
  const org=await company('Тест · Неон'), other=await company('Тест · Хром');
  const owner=await invite(org,'qa_neon_dir_1207','OWNER');
  const deputy=await invite(org,'qa_neon_run_1207','MEMBER');
  const accountant=await invite(org,'qa_neon_fin_1207','MEMBER');
  const outside=await invite(other,'qa_chrome_dir_1207','OWNER');
  const me=t=>request('/me',null,t);
  const [o,d,a,x]=await Promise.all([owner,deputy,accountant,outside].map(me));
  await request('/corporations/me/members/'+d.player.id,{action:'ROLE',role:'DEPUTY'},owner,200,'PATCH');
  await request('/corporations/members/'+a.player.id+'/payroll',{version:o.corporation.members.find(m=>m.id===a.player.id).payroll_version,accountant:true},owner,200,'PATCH');
  await db.query('UPDATE players SET personal_credits=1000 WHERE id=ANY($1::uuid[])',[[o,d,a,x].map(v=>v.player.id)]);
  // Isolated fixture: set an exact stock with corresponding inventory lots.
  async function stock(units) {
    const c=await db.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT singleton FROM wave1_training_target WHERE singleton FOR UPDATE');
      const current=(await c.query('SELECT stored_data FROM wave1_companies WHERE corporation_id=$1 FOR UPDATE',[org.id])).rows[0].stored_data;
      if(current>units) await withdraw(c,org.id,current-units);
      if(current<units) await depositCorporate(c,org.id,units-current,0,'PRODUCTION');
      await c.query('UPDATE wave1_companies SET stored_data=$2 WHERE corporation_id=$1',[org.id,units]);
      await c.query('COMMIT');
    } catch(e) {await c.query('ROLLBACK');throw e;} finally {c.release();}
  }
  const cmd=(t,action,requestId,status=200)=>request('/wave1/training',{action,requestId},t,status);
  const apply=async t=>{const id=randomUUID();await cmd(t,'request-memory',id);return id;};
  await stock(10);
  const ownerReq=await apply(owner), depReq=await apply(deputy);
  const queued=(await me(owner)).wave.training;
  assert.deepEqual(queued.memoryBudget,{available:10,requested:20,unitCost:10});
  const candidates=[[owner,ownerReq],[deputy,depReq]];
  // Dispatch both real approvals before either response completes.
  const approved=await Promise.allSettled(candidates.map(([t,key])=>cmd(t,'approve-memory',key)));
  assert.equal(approved.filter(r=>r.status==='fulfilled').length,1);
  const others=candidates[approved.findIndex(r=>r.status==='rejected')];
  const waiting=(await me(owner)).wave.training;
  assert.deepEqual(waiting.memoryBudget,{available:0,requested:10,unitCost:10});
  assert.equal(waiting.pendingMemory[0].id,others[1]);
  assert.equal((await cmd(others[0],'approve-memory',others[1],409)).error.code,'COMPANY_DATA_REQUIRED');
  await stock(30);
  await cmd(others[0],'approve-memory',others[1]);
  await cmd(accountant,'approve-memory',await apply(accountant));
  for(const [t,id] of [[owner,o.player.id],[deputy,d.player.id],[accountant,a.player.id]]) {
    const v=await me(t), r=v.memoryApproval;
    assert.equal(r.applicantId,id);
    assert.equal(r.approvedById,id);
    assert.equal(r.approvedByName,v.player.displayName);
    assert.equal(Number(v.player.personalCredits),700);
  }
  assert.equal((await me(outside)).wave.training.recentApprovals.some(r=>r.companyName===org.name),false);
  await request('/corporations/me/leave',{},outside);
  const invitation=await request('/corporations/invitations',{playerName:'qa_chrome_dir_1207'},owner,201);
  await request('/corporations/invitations/'+invitation.id+'/accept',{},outside);
  const key=await apply(outside);
  await cmd(deputy,'approve-memory',key);
  await cmd(owner,'approve-memory',key); // Lost response: original reviewer must be preserved.
  const report=await me(outside);
  assert.equal(report.wave.training.memoryBudget,null);
  assert.equal(report.memoryApproval.approvedById,d.player.id);
  assert.equal(report.wave.training.recentApprovals.filter(r=>r.id===key).length,1);
  assert.equal(report.wave.storedData,0);
  if(origin && process.env.WAVE1_BROWSER_DRIVER) {
    const {chromium}=createRequire(import.meta.url)(process.env.WAVE1_BROWSER_DRIVER);
    const browser=await chromium.launch({executablePath:process.env.WAVE1_BROWSER_EXE,headless:true});
    try {
      const page=await browser.newPage();
      await page.addInitScript(token=>localStorage.setItem('hvdToken',token),outside);
      await page.goto(origin);
      await page.locator('[data-tab="profile"]').click();
      await page.locator('#trainingMemory').getByText('Согласовал(а): '+d.player.displayName,{exact:false}).waitFor();
      await page.locator('[data-tab="corporation"]').click();
      await page.locator('#memoryReceipts .item').filter({hasText:x.player.displayName}).getByText('Согласовал(а): '+d.player.displayName,{exact:false}).waitFor();
    } finally {await browser.close();}
  }
  await request('/corporations/me/leave',{},outside);
  const former=await me(outside);
  assert.equal(former.corporation,null);
  assert.deepEqual(former.memoryApproval,report.memoryApproval);
  console.log('PASS 10 available / 20 requested; competing approvals debit once, all three leadership roles can self-approve, applicant and company see the real reviewer, retry cannot rewrite history, personal receipt survives departure.');
}
