import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {randomUUID} from 'node:crypto';

// Runs on the empty smoke database or a disposable restore with real test memberships.
export async function checkLeadership({db,request,company,invite,origin}) {
  const org=await company('Тест · Неон');
  const directorLogin='qa_neon_dir_1207';
  const director=await invite(org,directorLogin,'OWNER');
  const member=await invite(org,'qa_neon_run_1207','MEMBER');
  const me=t=>request('/me',null,t);
  const gate='/operator/wave1/leadership', operator=process.env.OPERATOR_TOKEN;
  const leave=t=>request('/corporations/me/leave',{},t);
  const mode=(t,expected=200)=>request('/wave1/storage-mode',{mode:'accumulate'},t,expected);
  const buy=(t,expected=200)=>request('/wave1/support',{requestId:randomUUID()},t,expected);
  const decision=(t,action,requestId,status=200)=>request('/wave1/training',{action,requestId},t,status);
  const managerId=(await me(director)).player.id, memberId=(await me(member)).player.id;
  const initial=await me(director);
  for(const other of initial.corporation.members.filter(m=>![managerId,memberId].includes(m.id))) {
    await request('/corporations/me/members/'+other.id,{action:'REMOVE'},director,200,'PATCH');
  }
  await mode(member,403);
  await leave(director);
  const solo=await me(member);
  assert.deepEqual([solo.corporation.role,solo.wave.training.actingDirector,solo.wave.training.canSpend],['MEMBER',true,true]);
  await mode(member);
  await buy(member);
  await db.query('UPDATE players SET personal_credits=500 WHERE id=$1',[memberId]);
  const first=randomUUID();
  await decision(member,'request-memory',first);
  await decision(member,'approve-memory',first);
  assert.equal((await me(member)).wave.training.memory,true);
  async function addSecond() {
    const invitation=await request('/corporations/invitations',{playerName:directorLogin},member,201);
    await request('/corporations/invitations/'+invitation.id+'/accept',{},director);
  }
  const assign=(role,token,status=200)=>request(gate,{corporationId:org.id,playerId:managerId,role},token,status);
  for(const role of ['ACCOUNTANT','OWNER']) {
    await addSecond();
    const group=await me(member);
    assert.deepEqual([group.wave.training.actingDirector,group.wave.training.canSpend,group.wave.training.needsAppointment],[false,false,true]);
    assert.ok((await request(gate,null,operator)).some(c=>c.corporationId===org.id));
    await mode(member,403);
    await buy(member,403);
    await assign(role,member,401);
    const old=(await me(member)).corporation.members.find(m=>m.id===memberId);
    await request('/corporations/members/'+memberId+'/payroll',{version:old.payroll_version,accountant:true},member,403,'PATCH');
    const key=randomUUID();
    await decision(director,'request-memory',key);
    await decision(member,'approve-memory',key,403);
    if(origin && process.env.WAVE1_BROWSER_DRIVER) {
      const {chromium}=createRequire(import.meta.url)(process.env.WAVE1_BROWSER_DRIVER);
      const browser=await chromium.launch({executablePath:process.env.WAVE1_BROWSER_EXE,headless:true});
      try {
        const page=await browser.newPage();
        await page.goto(origin+'/leadership.html');
        await page.getByLabel('Токен организатора').fill(operator);
        await page.getByRole('button',{name:'Загрузить компании'}).click();
        await page.getByLabel('Компания',{exact:true}).selectOption(org.id);
        await page.getByLabel('Участник').selectOption(managerId);
        await page.getByLabel('Должность').selectOption(role);
        await page.getByRole('button',{name:'Назначить',exact:true}).click();
        await page.getByRole('status').filter({hasText:'Компаний, ожидающих назначения, нет'}).waitFor();
      } finally {await browser.close();}
    } else await assign(role,operator);
    await assign(role,operator);
    assert.ok(!(await request(gate,null,operator)).some(c=>c.corporationId===org.id));
    const appointee=await me(director);
    assert.equal(appointee.wave.training.needsAppointment,false);
    assert.equal(appointee.wave.training.canSpend,true);
    assert.equal(appointee.corporation.role,role==='OWNER'?'OWNER':'MEMBER');
    assert.ok(appointee.wave.training.pendingMemory.some(r=>r.id===key));
    await mode(director);
    await decision(director,'reject-memory',key);
    await buy(member,403);
    await leave(director);
    assert.equal((await me(member)).wave.training.actingDirector,true);
    await mode(member);
  }
  console.log('PASS 1 -> 2 -> 1 twice, sole MEMBER acted and spent, second admission revoked spending, only organizer filled vacancy, appointed accountant and director both handled requests, last member regained acting authority.');
}
