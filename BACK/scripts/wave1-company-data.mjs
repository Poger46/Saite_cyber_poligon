import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';

// Called only by the empty localhost smoke harness or the restored QA database harness.
export async function checkCompanyData({db,request,company,invite}) {
  const org=await company('Тест · Неон'), other=await company('Тест · Хром');
  const owner=await invite(org,'qa_neon_dir_1207','OWNER');
  const runner=await invite(org,'qa_neon_run_1207','MEMBER');
  const outsider=await invite(other,'qa_chrome_dir_1207','OWNER');
  const me=t=>request('/me',null,t);
  const cmd=(t,action,requestId,status=200)=>request('/wave1/training',{action,requestId},t,status);
  const player=(await me(runner)).player.id;
  // Prepare reproducible finances only inside the disposable database.
  await db.query('UPDATE players SET personal_credits=299 WHERE id=$1',[player]);
  const start=await me(runner);
  const snapshot=async()=>{const v=await me(runner);return [v.wave.storedData,v.wave.occupied,v.player.personalCredits,v.wave.training.actions,v.wave.training.memory];};
  const before=await snapshot(), id=randomUUID();
  await Promise.all([cmd(runner,'request-memory',id),cmd(runner,'request-memory',randomUUID())]);
  const pending=(await me(owner)).wave.training.pendingMemory.filter(r=>r.display_name===start.player.displayName);
  assert.equal(pending.length,1);
  const key=pending[0].id;
  await cmd(runner,'approve-memory',key,403);
  await cmd(outsider,'approve-memory',key,404);
  await cmd(owner,'approve-memory',key,409);
  assert.deepEqual(await snapshot(),before);
  await cmd(owner,'reject-memory',key);
  assert.equal((await me(runner)).wave.training.memoryRequest.status,'rejected');
  assert.deepEqual(await snapshot(),before);
  await db.query('UPDATE players SET personal_credits=500 WHERE id=$1',[player]);
  const next=randomUUID();
  await cmd(runner,'request-memory',next);
  await Promise.all([cmd(owner,'approve-memory',next),cmd(owner,'approve-memory',next)]);
  const result=await snapshot();
  assert.deepEqual(result,[before[0]-10,before[1]-10,200,before[3]-1,true]);
  await request('/wave1/personal-data',{operation:'sell'},runner,410);
  await cmd(runner,'memory',randomUUID(),409);
  const payroll=(await me(owner)).corporation.members.find(m=>m.id===player);
  await request('/corporations/members/'+player+'/payroll',{version:payroll.payroll_version,accountant:true},owner,200,'PATCH');
  const finance=randomUUID();
  await cmd(owner,'request-memory',finance);
  await cmd(runner,'reject-memory',finance);
  assert.equal((await me(owner)).wave.training.memoryRequest.status,'rejected');
  const memberRequest=randomUUID();
  await cmd(owner,'request-memory',memberRequest);
  await request('/corporations/me/leave',{},owner);
  const cancelled=(await db.query('SELECT status FROM wave1_memory_requests WHERE id=$1',[memberRequest])).rows[0];
  assert.equal(cancelled.status,'cancelled');
  assert.equal((await me(runner)).wave.storedData,result[0]);
  console.log('PASS corporate data: concurrent requests merged, foreign approval and self-approval by member denied, insufficient credits rolled back, rejection cost zero, approval debited company 10 and applicant 300 + 1 exactly once, exit cancelled pending request.');
}
