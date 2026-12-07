import assert from 'node:assert/strict';

export async function checkShares({db,request,company,invite}) {
  const corp=await company('Доли');
  const runner=await invite(corp,'shares_runner','OWNER',true);
  const first=await invite(corp,'shares_first','MEMBER');
  const me=token=>request('/me',null,token);
  const runnerId=(await me(runner)).player.id;
  const leave=token=>request('/corporations/me/leave',{},token);
  const one=async(sql,args)=>(await db.query(sql,args)).rows[0];
  const rate=async(token,id,settings,expected=200)=>{
    const {payroll_version:version}=await one("SELECT payroll_version FROM corporation_memberships WHERE player_id=$1 AND status='ACTIVE'",[id]);
    return request('/corporations/members/'+id+'/payroll',{version,...settings},token,expected,'PATCH');
  };
  const command=async(action,options={})=>{
    const {version}=(await me(runner)).wave.training;
    return request('/wave1/training',{action,version,...options},runner);
  };
  const state=async()=>(await one('SELECT state FROM wave1_training WHERE corporation_id=$1',[corp.id])).state;
  const advance=async due=>{
    assert.ok(Number.isSafeInteger(due));
    await db.query("UPDATE wave1_clock SET epoch=clock_timestamp()-($1::bigint*interval '1 millisecond')",[due+1]);
  };
  async function openTarget() {
    if ((await me(runner)).wave.training.phase==='unknown') {
      await command('scan');
      await advance((await state()).due);
    }
    await command('play');
    for (const node of ['A1','D1','G1','EXIT']) await command('move',{node});
    await command('decode');
    await advance((await state()).due);
  }
  const balances=()=>one(`SELECT t.stock,w.stored_data AS treasury,c.credits,p.personal_credits,
      (SELECT coalesce(sum(remaining),0)::int FROM wave1_training_events WHERE corporation_id=w.corporation_id AND player_id=p.id) AS personal,
      (SELECT count(*)::int FROM wave1_training_events WHERE corporation_id=w.corporation_id AND kind='TRANSFER') AS deliveries
      FROM wave1_companies w JOIN corporations c ON c.id=w.corporation_id
      CROSS JOIN wave1_training_target t CROSS JOIN players p WHERE w.corporation_id=$1 AND p.id=$2`,[corp.id,runnerId]);
  async function begin() {
    const quota=(await me(runner)).wave.training.allowance;
    await command('transfer',{amount:10});
    const pending=await state();
    assert.equal(pending.reserved,10);
    assert.equal((await me(runner)).wave.training.allowance,quota-10);
    return {before:await balances(),due:pending.due,quota};
  }
  async function delivered(label,transfer,personal,viewer=runner) {
    const {before,quota}=transfer;
    const [a,b]=await Promise.all([me(viewer),me(viewer)]);
    for (const {wave} of [a,b]) {
      assert.equal(wave.reserved,0);
      assert.equal(wave.training.allowance,quota-10);
    }
    const after=await balances();
    assert.deepEqual([before.stock-after.stock,after.personal-before.personal,after.treasury-before.treasury,
      after.deliveries-before.deliveries],[10,personal,10-personal,1],label);
    assert.deepEqual([after.credits,after.personal_credits],[before.credits,before.personal_credits]);
    const entry=await one("SELECT amount,personal FROM wave1_training_events WHERE corporation_id=$1 AND kind='TRANSFER' ORDER BY game_ms DESC LIMIT 1",[corp.id]);
    assert.deepEqual(entry,{amount:10,personal});
    console.log('PASS '+label+' source -10 personal +'+personal+' company +'+(10-personal));
  }
  await request('/wave1/storage-mode',{mode:'monetize'},runner);
  await rate(first,runnerId,{hack_credit_pct:100},403);
  await rate(runner,runnerId,{hack_credit_pct:30});
  await openTarget();
  let t=await begin();
  await leave(first);
  await advance(t.due);
  await delivered('runner alone at delivery',t,0);

  t=await begin();
  const accountant=await invite(corp,'shares_accountant','MEMBER');
  await advance(t.due);
  await delivered('member joins during transfer at 30%',t,0);
  const accountantId=(await me(accountant)).player.id;
  await rate(runner,accountantId,{accountant:true});
  const director=await invite(corp,'shares_director','MEMBER');
  const directorId=(await me(director)).player.id;
  await request('/corporations/me/members/'+directorId,{action:'TRANSFER_OWNER'},runner,200,'PATCH');
  t=await begin();
  await rate(accountant,runnerId,{hack_credit_pct:50});
  await advance(t.due);
  // The director changes the rate AFTER the deadline, before anyone reads a profile.
  await rate(director,runnerId,{hack_credit_pct:30});
  await delivered('accountant changes rate before delivery; director resets it after',t,0);

  await db.query("UPDATE wave1_clock SET epoch=epoch-interval '25 hours'");
  await openTarget();
  t=await begin();
  await rate(director,runnerId,{hack_credit_pct:50});
  await advance(t.due);
  // This mutation is the first application command after delivery is due.
  await leave(director);
  await delivered('director changes rate before delivery then leaves after deadline',t,0);

  // Restore a director through the ordinary invitation path and let them leave before delivery.
  const next=await invite(corp,'shares_next','OWNER');
  t=await begin();
  const excluded=process.argv.includes('--exclude');
  if (excluded) {
    await request('/corporations/me/members/'+runnerId,{action:'REMOVE'},next,200,'PATCH');
  } else {
    await leave(next);
    await advance(t.due);
    await delivered('director leaves before delivery; two members remain',t,0);
    t=await begin();
    await leave(runner);
  }
  assert.equal((await state()).reserved,0);
  for (const when of ['immediately','after deadline']) {
    if (when==='after deadline') await advance(t.due);
    const {wave}=await me(accountant);
    assert.equal(wave.training.allowance,t.quota);
    assert.equal(wave.reserved,0);
    assert.deepEqual(await balances(),t.before);
  }
  console.log('PASS runner '+(excluded?'excluded':'leaves')+' during transfer: source and both wallets unchanged, 10 capacity and quota released immediately, no delivery after deadline.');
}
