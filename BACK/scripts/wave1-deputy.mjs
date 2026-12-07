import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';

export async function checkDeputy({db,request,company,invite,origin}) {
  const org=await company('Тест · Неон'), other=await company('Тест · Хром');
  const owner=await invite(org,'qa_neon_dir_1207','OWNER');
  const deputy=await invite(org,'qa_neon_run_1207','MEMBER');
  const peer=await invite(org,'qa_neon_fin_1207','MEMBER');
  const extra=await invite(other,'qa_chrome_dir_1207','OWNER');
  const me=t=>request('/me',null,t);
  const [o,d,p,x]=await Promise.all([owner,deputy,peer,extra].map(me));
  const ownerId=o.player.id, depId=d.player.id, peerId=p.player.id, extraId=x.player.id;
  const roster=(t,who,body,status=200)=>request('/corporations/me/members/'+who,body,t,status,'PATCH');
  const role=(t,who,role,status=200)=>roster(t,who,{action:'ROLE',role},status);
  const spend=(t,status=200)=>request('/wave1/storage-mode',{mode:'accumulate'},t,status);
  const payroll=async(t,who,patch)=>{
    const target=(await me(t)).corporation.members.find(m=>m.id===who);
    return request('/corporations/members/'+who+'/payroll',{version:target.payroll_version,...patch},t,200,'PATCH');
  };
  await role(deputy,depId,'DEPUTY',403);
  if(origin && process.env.WAVE1_BROWSER_DRIVER) {
    const {chromium}=createRequire(import.meta.url)(process.env.WAVE1_BROWSER_DRIVER);
    const browser=await chromium.launch({executablePath:process.env.WAVE1_BROWSER_EXE,headless:true});
    try {
      const page=await browser.newPage();
      await page.addInitScript(token=>localStorage.setItem('hvdToken',token),owner);
      await page.goto(origin);
      await page.locator('[data-tab="corporation"]').click();
      const response=page.waitForResponse(r=>r.url().endsWith('/me/members/'+depId));
      await page.locator('[data-role="DEPUTY"][data-id="'+depId+'"]').click();
      assert.equal((await response).status(),200);
      await page.locator('.tag').filter({hasText:'Заместитель директора'}).first().waitFor();
    } finally {await browser.close();}
  } else await role(owner,depId,'DEPUTY');
  await spend(deputy);
  await role(deputy,peerId,'OFFICER');
  await role(deputy,peerId,'DEPUTY',403);
  await roster(deputy,ownerId,{action:'REMOVE'},403);
  await roster(deputy,depId,{action:'TRANSFER_OWNER'},403);
  await payroll(deputy,peerId,{purchase_pay:20,accountant:true});
  await payroll(deputy,peerId,{accountant:false});
  await request('/corporations/me/leave',{},extra);
  const inv=await request('/corporations/invitations',{playerName:'qa_chrome_dir_1207'},deputy,201);
  await request('/corporations/invitations/'+inv.id+'/accept',{},extra);
  await role(owner,peerId,'DEPUTY');
  assert.equal((await role(owner,extraId,'DEPUTY',409)).error.code,'DEPUTY_LIMIT');
  await role(deputy,peerId,'MEMBER',403);
  await roster(deputy,peerId,{action:'REMOVE'},403);
  await role(owner,peerId,'MEMBER');
  await role(owner,depId,'MEMBER');
  await spend(deputy,403);
  await role(owner,depId,'DEPUTY');
  await request('/corporations/me/leave',{},owner);
  const unattended=await me(deputy);
  assert.deepEqual([unattended.corporation.role,unattended.wave.training.canSpend,unattended.wave.training.needsAppointment],['DEPUTY',true,false]);
  assert.ok((await request('/operator/wave1/leadership',null,process.env.OPERATOR_TOKEN)).some(c=>c.corporationId===org.id));
  await db.query('UPDATE players SET personal_credits=500 WHERE id=$1',[extraId]);
  const key=randomUUID();
  await request('/wave1/training',{action:'request-memory',requestId:key},extra);
  await request('/wave1/training',{action:'approve-memory',requestId:key},deputy);
  assert.equal((await me(extra)).wave.training.memory,true);
  await request('/wave1/support',{requestId:randomUUID()},deputy);
  await payroll(deputy,peerId,{hack_credit_pct:35});
  await roster(deputy,extraId,{action:'REMOVE'});
  assert.equal((await me(extra)).corporation,null);
  await roster(deputy,peerId,{action:'TRANSFER_OWNER'},403);
  console.log('PASS deputy: director assigns and removes, 2-seat limit, personnel/payroll/invitations/data approval and purchase, no delegation or removal of peers or director; authority survives director departure.');
}
