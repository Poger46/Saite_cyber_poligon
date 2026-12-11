import assert from 'node:assert/strict';
import {randomUUID,randomBytes} from 'node:crypto';
import {createServer} from 'node:net';
import {createServer as createHttpServer} from 'node:http';
import {readFile,readdir} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import pg from 'pg';

// The normal demo requires an empty database. Recovery can also run on an explicitly named restored copy.
const recoveryCopy=['--recovery-copy','--bids-copy','--cascade-copy','--support-copy','--storage-copy','--upgrade-copy','--funding-copy','--funded-lot-copy','--kit-saving-copy','--kit-restart-copy','--economy-audit-copy','--support-requote-copy'].some(arg=>process.argv.includes(arg));
const url=new URL(process.env.WAVE1_TEST_PG_URL);
assert.ok(['127.0.0.1','localhost'].includes(url.hostname));
if(recoveryCopy) assert.match(url.pathname,/^\/qa_recovery_[0-9a-f]{12}$/);
const db=new pg.Pool({connectionString:url.href});
const sqlDir=new URL('../sql/',import.meta.url);
if(recoveryCopy) {
  const {rows:[source]}=await db.query('SELECT current_database() AS name,count(*)::int AS companies FROM wave1_companies');
  assert.equal(source.name,url.pathname.slice(1));assert.ok(source.companies>0);
  if(!process.argv.includes('--cascade-copy') && !process.argv.includes('--kit-restart-copy') && !process.argv.includes('--economy-audit-copy') && !process.argv.includes('--support-requote-copy')) {
    await db.query(await readFile(new URL('014_gateway_recovery.sql',sqlDir),'utf8'));
    await db.query(await readFile(new URL('015_auction_publication.sql',sqlDir),'utf8'));
    await db.query(await readFile(new URL('016_auction_bids.sql',sqlDir),'utf8'));
  }
  console.log('PASS restored copy with '+source.companies+' existing companies');
} else {
  const tables=await db.query("SELECT count(*)::int n FROM pg_tables WHERE schemaname='public'");
  assert.equal(tables.rows[0].n,0,'Native demo requires an empty database');
  for(const file of (await readdir(sqlDir)).filter(f=>f.endsWith('.sql')).sort()) {
    await db.query(await readFile(new URL(file,sqlDir),'utf8'));
  }
  assert.equal((await db.query('SELECT count(*)::int AS n FROM corporations')).rows[0].n,0);
}
const probe=createServer();
await new Promise(r=>probe.listen(0,'127.0.0.1',r));
const port=probe.address().port;
await new Promise(r=>probe.close(r));
Object.assign(process.env,{HOST:'127.0.0.1',PORT:String(port),CYBER_WAVE1:'1',DATABASE_URL:url.href,TOKEN_SECRET:randomUUID(),OPERATOR_TOKEN:randomUUID()});
const origin='http://127.0.0.1:'+port;
const restartScenario=process.env.KIT_RESTART_PHASE?.split('-')[0];
const restartModule={boundaries:'./wave1-kit-boundaries.mjs',decision:'./wave1-kit-decisions.mjs',lower:'./wave1-kit-lower.mjs'}[restartScenario]??'./wave1-kit-restart-cases.mjs';
const kitRestart=process.argv.includes('--kit-restart-copy')?await import(restartModule):null;
if(kitRestart) await kitRestart.beforeStart(db,process.env.KIT_RESTART_PHASE);
const separateWorker=process.argv.includes('--economy-audit-copy') && ['sale-proposals','raid-defense-restart','raid-defense-crash','raid-after-commit','game-backdoor-restart','game-backdoor-restart-early','raid-release'].includes(process.env.ECONOMY_SUITE);
if(!separateWorker) await import('../src/server.mjs');
async function request(path,data,token,expected=200,method=data?'POST':'GET') {
  const res=await fetch(origin+'/api/v1'+path,{method,headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})},body:data?JSON.stringify(data):undefined});
  const body=await res.json();
  assert.ok([expected].flat().includes(res.status),JSON.stringify({path,status:res.status,error:body.error||body.code}));
  return body;
}
// This loopback transport accepts the client's bytes and never forwards them to the application.
async function dropBidBeforeDelivery(company,command) {
  const snapshot=async()=>(await db.query(`SELECT c.credits,w.reserved_credits,
    (SELECT count(*)::int FROM wave1_bids WHERE company=c.id AND request_id=$2) AS bids
    FROM corporations c JOIN wave1_companies w ON w.corporation_id=c.id WHERE c.id=$1`,[company,command.requestId])).rows[0];
  const before=await snapshot();
  assert.equal(before.bids,0);assert.equal(before.reserved_credits,'0');
  let received;
  const cut=createHttpServer(async(req,res)=>{
    const chunks=[];
    for await(const chunk of req) chunks.push(chunk);
    received=Buffer.concat(chunks).toString();
    res.destroy();
  });
  await new Promise(resolve=>cut.listen(0,'127.0.0.1',resolve));
  try {
    await assert.rejects(fetch('http://127.0.0.1:'+cut.address().port+'/api/v1/wave1/bids',{
      method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(command)
    }),TypeError);
  } finally {await new Promise(resolve=>cut.close(resolve));}
  assert.deepEqual(JSON.parse(received),command);
  assert.deepEqual(await snapshot(),before);
}
const admin=process.env.OPERATOR_TOKEN;
async function invite(corp,username,role,netrunner=false,onCredentials) {
  const password=randomBytes(20).toString('hex');
  const {token}=await request('/operator/wave1/invitations',{corporationId:corp.id,username,role,netrunner},admin,201);
  const credentials={username,password,displayName:username,invitationToken:token};
  await request('/auth/register',credentials,null,201);
  if(onCredentials) onCredentials({username,password});
  const session=await request('/auth/login',{username,password});
  return session.accessToken;
}
async function company(name) {
  const data={name,idempotencyKey:randomUUID()};
  const group=await request('/operator/wave1/companies',data,admin,201);
  assert.deepEqual(await request('/operator/wave1/companies',data,admin,201),group);
  return group;
}
try {
  if(process.argv.includes('--support-requote-copy')) {
    const {checkSupportRequote}=await import('./wave1-support-requote.mjs');
    const {browserRun}=await import('./copy-browser.mjs');
    await checkSupportRequote({db,request,company,invite,origin,browserRun});
    await db.end();process.exit(0);
  }
  if(process.argv.includes('--economy-audit-copy')) {
    const suite=process.env.ECONOMY_SUITE;
    const historyOrder={'raid-history-old-first':'old-first','raid-history-new-first':'new-first',
      'raid-history-old-before-fourth-retry':'old-before-fourth-retry','raid-history-old-after-fourth-retry':'old-after-fourth-retry',
      'raid-history-old-before-fifth-error':'old-before-fifth-error','raid-history-old-after-fifth-error':'old-after-fifth-error',
      'raid-history-old-before-fourth-error':'old-before-fourth-error','raid-history-old-after-fourth-error':'old-after-fourth-error',
      'raid-history-old-before-third-retry':'old-before-third-retry','raid-history-old-after-third-retry':'old-after-third-retry',
      'raid-history-old-before-third-error':'old-before-third-error','raid-history-old-after-third-error':'old-after-third-error',
      'raid-history-old-before-final-retry':'old-before-final-retry','raid-history-old-after-final-retry':'old-after-final-retry',
      'raid-history-old-before-second-error':'old-before-second-error','raid-history-old-after-second-error':'old-after-second-error',
      'raid-history-old-before-retry':'old-before-retry','raid-history-old-after-retry':'old-after-retry',
      'raid-history-old-before-error':'old-first','raid-history-old-after-error':'new-first'}[suite];
    if(historyOrder || ['raid-defense-tie','raid-history-reopen'].includes(suite)) {
      const {checkDefenseTie}=await import('./wave1-raid-defense-tie.mjs');
      await checkDefenseTie({db,request,company,invite,origin,reopenHistory:suite!=='raid-defense-tie',
        responseOrder:historyOrder,failContinuation:suite.endsWith('-error') || suite.endsWith('-retry')});
      await db.end();process.exit(0);
    }
    if(suite==='raid-defense') {
      const {checkRaidDefense}=await import('./wave1-raid-defense.mjs');
      await checkRaidDefense({db,request,company,invite,origin});
      await db.end();process.exit(0);
    }
    if(suite==='map-raid' || suite==='map-raid-memory') {
      const {checkMapRaid}=await import('./wave1-map-raid.mjs');
      await checkMapRaid({db,request,company,invite,origin,buyMemory:suite==='map-raid-memory'});
      await db.end();process.exit(0);
    }
    if(suite==='game-backdoor') {
      const {checkGameBackdoor}=await import('./wave1-game-backdoor.mjs');
      await checkGameBackdoor({db,request,company,invite});
      await db.end();process.exit(0);
    }
    if(suite==='gateway-entry-deadline') {
      const {checkEntryDeadline}=await import('./wave1-entry-deadline.mjs');
      await checkEntryDeadline({db,request,company,invite});
      await db.end();process.exit(0);
    }
    if(suite==='raid-shared-quota') {
      const {checkSharedQuota}=await import('./wave1-shared-quota.mjs');
      await checkSharedQuota({db,request,company,invite});
      await db.end();process.exit(0);
    }
    if(['raid-transfer-expiry','raid-transfer-sale'].includes(suite)) {
      const {checkRaidTransferBoundary}=await import('./wave1-raid-transfer-boundaries.mjs');
      await checkRaidTransferBoundary({db,request,company,invite,origin,sale:suite==='raid-transfer-sale'});
      await db.end();process.exit(0);
    }
    if(suite==='raid-rewards') {
      const {checkRaidRewards}=await import('./wave1-raid-rewards.mjs');
      await checkRaidRewards({db,request,company,invite});
      await db.end();process.exit(0);
    }
    if(suite==='segment') {
      const {checkSegment}=await import('./wave1-segment.mjs');
      await checkSegment({db,request,company,invite,origin});
      await db.end();process.exit(0);
    }
    if(suite==='player-controls') {
      const {checkPlayerControls}=await import('./wave1-player-controls.mjs');
      await checkPlayerControls({db,request,company,invite,origin});
      await db.end();process.exit(0);
    }
    if(suite==='gateway-discovery') {
      const {checkDiscovery}=await import('./wave1-gateway-discovery.mjs');
      await checkDiscovery({db,request,company,invite,origin});
      await db.end();process.exit(0);
    }
    if(separateWorker) {
      let worker;
      async function launch(probe) {
        const args=probe?['--experimental-loader',new URL('./wave1-raid-crash-probe.mjs',import.meta.url).href]:[];
        args.push(fileURLToPath(new URL('../src/server.mjs',import.meta.url)));
        worker=spawn(process.execPath,args,{stdio:probe?['ignore','inherit','inherit','ipc']:['ignore','inherit','inherit'],
          env:probe?{...process.env,QA_RAID_CRASH:JSON.stringify(probe)}:process.env});
        await once(worker,'spawn');
        const deadline=Date.now()+15000;
        while(Date.now()<deadline && worker.exitCode===null && !worker.signalCode) {
          const ready=await fetch(origin+'/api/v1/ready',{signal:AbortSignal.timeout(1500)}).catch(()=>null);
          if(ready?.ok) {
            const runtime=await request('/operator/runtime',null,admin);
            assert.equal(runtime.workerPid,worker.pid);assert.equal(runtime.sweepLeader,true);
            return worker.pid;
          }
          await delay(100);
        }
        throw Error('Restored game server did not become ready');
      }
      async function stop() {
        if(!worker?.pid || worker.exitCode!==null || worker.signalCode) return;
        const finished=once(worker,'exit');
        worker.kill('SIGTERM');
        const [code]=await finished;
        assert.equal(code,0,'Restored game server did not stop cleanly');
      }
      async function restart(whileStopped) {
        const before=worker.pid;
        await stop();
        if(whileStopped) await whileStopped();
        const after=await launch();
        assert.notEqual(after,before);
        return {before,after};
      }
      async function crashAt(probe,trigger,inspect,whileStopped) {
        await stop();
        const before=await launch(probe);
        const checkpoint=once(worker,'message',{signal:AbortSignal.timeout(20000)});
        try {
          await trigger();
          const [evidence]=await checkpoint;
          assert.equal(evidence.checkpoint,probe.checkpoint??'before-second');
          await inspect(evidence.state);
          const finished=once(worker,'exit');
          assert.ok(worker.kill('SIGKILL'));
          assert.deepEqual(await finished,[null,'SIGKILL']);
          await whileStopped(evidence.backend);
        } finally {
          if(worker.exitCode===null && worker.signalCode===null) {
            const finished=once(worker,'exit');worker.kill('SIGKILL');await finished;
          }
        }
        const after=await launch();
        assert.notEqual(after,before);
        return {before,after};
      }
      try {
        await launch();
        if(suite==='raid-release') {
          const {checkRaidRelease}=await import('./wave1-raid-release.mjs');
          await checkRaidRelease({db,request,company,invite,restart,origin});
        } else if(suite.startsWith('game-backdoor-restart')) {
          const {checkGameBackdoor}=await import('./wave1-game-backdoor.mjs');
          await checkGameBackdoor({db,request,company,invite,restart,restartBeforeDue:suite==='game-backdoor-restart-early'});
        } else if(suite!=='sale-proposals') {
          const {checkDefenseTie}=await import('./wave1-raid-defense-tie.mjs');
          await checkDefenseTie({db,request,company,invite,origin,restart,
            crashBetween:suite==='raid-defense-crash'?crashAt:null,crashAfter:suite==='raid-after-commit'?crashAt:null});
        } else {
          const {checkSaleProposals}=await import('./wave1-sale-proposals.mjs');
          const {browserRun}=await import('./copy-browser.mjs');
          await checkSaleProposals({db,request,company,invite,origin,browserRun,restart});
        }
      } finally {await stop();}
      await db.end();process.exit(0);
    }
    if(['equipment-lot','unsold-equipment','unsold-variations','equipment-relot','equipment-buyer-default'].includes(suite)) {
      const {checkEquipmentLot}=await import('./wave1-equipment-lot.mjs');
      const {browserRun}=await import('./copy-browser.mjs');
      const ctx={db,request,company,invite,origin,browserRun};
      if(suite==='unsold-variations') {
        for(const variant of ['credits-data','data-credits','mixed']) await checkEquipmentLot(ctx,true,variant);
      } else if(suite==='equipment-buyer-default') await checkEquipmentLot(ctx,true,'buyer-default');
      else if(suite==='equipment-relot') await checkEquipmentLot(ctx,true,'relot');
      else await checkEquipmentLot(ctx,suite==='unsold-equipment');
      await db.end();process.exit(0);
    }
    const {checkEconomy}=await import(['equipment','raid'].includes(suite)?'./wave1-equipment-raid.mjs':'./wave1-economy-audit.mjs');
    const suffix=randomBytes(4).toString('hex');
    await checkEconomy({db,request,company:name=>company(name+' '+suffix),
      invite:(corp,name,...args)=>invite(corp,name.slice(0,20)+'_'+suffix,...args)},process.env.ECONOMY_SUITE);
    await db.end();process.exit(0);
  }
  if(kitRestart) {
    await kitRestart.checkPhase({db,request,company,invite,origin},process.env.KIT_RESTART_PHASE);
    await db.end();
    process.kill(process.pid,'SIGTERM');
    await new Promise(()=>{});
  } else if(process.argv.includes('--kit-saving-copy')) {
    const {checkKitSaving}=await import('./wave1-kit-saving-cases.mjs');
    const {browserRun,withTabs}=await import('./copy-browser.mjs');
    await checkKitSaving({db,request,company,invite,origin,browserRun:withTabs?browserRun:null});
    await db.end();process.exit(0);
  }
  if(process.argv.includes('--funded-lot-copy')) {
    const {checkFundedLot}=await import('./wave1-funded-lot-cases.mjs');
    const {browserRun,withTabs}=await import('./copy-browser.mjs');
    await checkFundedLot({db,request,company,invite,origin,browserRun:withTabs?browserRun:null});
    await db.end();process.exit(0);
  }
  if(process.argv.includes('--funding-copy')) {
    const {checkStorageFunding}=await import('./wave1-storage-funding-cases.mjs');
    const {browserRun,withTabs}=await import('./copy-browser.mjs');
    await checkStorageFunding({db,request,company,invite,origin,browserRun:withTabs?browserRun:null});
    await db.end();process.exit(0);
  }
  if(process.argv.includes('--storage-copy')) {
    const {checkStorageForecast}=await import('./wave1-storage-forecast-cases.mjs');
    const {browserRun,withTabs}=await import('./copy-browser.mjs');
    await checkStorageForecast({db,request,company,invite,origin,browserRun:withTabs?browserRun:null});
    await db.end();process.exit(0);
  }
  if(process.argv.includes('--upgrade-copy')) {
    const {checkStorageUpgrade}=await import('./wave1-storage-upgrade-cases.mjs');
    const {browserRun,withTabs}=await import('./copy-browser.mjs');
    await checkStorageUpgrade({db,request,company,invite,origin,browserRun:withTabs?browserRun:null});
    await db.end();process.exit(0);
  }
  if(process.argv.includes('--support-copy')) {
    const {checkSupportPurchase}=await import('./wave1-support-cases.mjs');
    const {browserRun,withTabs}=await import('./copy-browser.mjs');
    await checkSupportPurchase({db,request,company,invite,origin,browserRun:withTabs?browserRun:null});
    await db.end();process.exit(0);
  }
  if(process.argv.includes('--cascade-copy')||process.argv.includes('--cascade')) {
    const {checkCascade}=await import('./wave1-cascade-cases.mjs');
    await checkCascade({db,request,company,invite});
    await db.end();process.exit(0);
  }
  if(process.argv.includes('--bids')||process.argv.includes('--bids-copy')) {
    const {checkBids}=await import('./wave1-bid-cases.mjs');
    await checkBids({db,request,company,invite,origin,dropBidBeforeDelivery});
    await db.end();process.exit(0);
  }
  if(recoveryCopy||process.argv.includes('--recovery')) {
    const {checkRecovery}=await import('./wave1-recovery-cases.mjs');
    await checkRecovery({db,request,company,invite,dropBidBeforeDelivery});
    await db.end();
    process.exit(0);
  }
  if(process.argv.includes('--approval-queue')) {
    const {checkApprovalQueue}=await import('./wave1-approval-queue.mjs');
    await checkApprovalQueue({db,request,company,invite,origin});
    await db.end();
    process.exit(0);
  }
  if(process.argv.includes('--deputy')) {
    const {checkDeputy}=await import('./wave1-deputy.mjs');
    await checkDeputy({db,request,company,invite,origin});
    await db.end();
    process.exit(0);
  }
  if(process.argv.includes('--leadership')) {
    const {checkLeadership}=await import('./wave1-leadership.mjs');
    await checkLeadership({db,request,company,invite,origin});
    await db.end();
    process.exit(0);
  }
  if(process.argv.includes('--company-data')) {
    const {checkCompanyData}=await import('./wave1-company-data.mjs');
    await checkCompanyData({db,request,company,invite});
    await db.end();
    process.exit(0);
  }
  if (process.argv.includes('--storage-sale')) {
    const {checkStorageSale}=await import('./wave1-storage-sale.mjs');
    await checkStorageSale({db,request,company,invite});
    await db.end();
    process.exit(0);
  }
  if (process.argv.includes('--departure')) {
    const {checkShares}=await import('./wave1-shares.mjs');
    await checkShares({db,request,company,invite});
    await db.end();
    process.exit(0);
  }
  if (process.argv.includes('--mixed')) {
    const {checkMixed}=await import('./wave1-mixed.mjs');
    const accepted=await checkMixed({db,request,company,invite});
    await db.end();
    process.exit(accepted?0:2);
  }
  if (process.argv.includes('--partial')) {
    const {checkPartial}=await import('./wave1-partial.mjs');
    await checkPartial({db,request,company,invite,origin});
    await db.end();
    process.exit(0);
  }
  if (process.argv.includes('--shares')) {
    const {checkShares}=await import('./wave1-shares.mjs');
    await checkShares({db,request,company,invite});
    await db.end();
    process.exit(0);
  }
  assert.match(await (await fetch(origin)).text(),/registerForm/);
  const a=await company('Альфа'), b=await company('Бета');
  await request('/operator/wave1/companies',{name:'Недоступная',idempotencyKey:randomUUID()},null,401);
  await request('/auth/register',{username:'noinvite',password:randomBytes(20).toString('hex'),displayName:'Без приглашения'},null,403);
  const first=await invite(a,'alpha_owner','OWNER');
  const second=await invite(b,'beta_owner','OWNER',true);
  const member=await invite(a,'alpha_member','MEMBER');
  const snapshot=async token=>(await request('/me',null,token)).wave;
  for(const token of [first,second,member]){
    const s=await snapshot(token);
    assert.deepEqual([s.credits,s.storedData,s.externalData],['2500',40,10]);
  }
  assert.equal((await db.query("SELECT count(*)::int n FROM nodes WHERE corporation_id=ANY($1::uuid[])",[[a.id,b.id]])).rows[0].n,6);
  await request('/wave1/storage-mode',{mode:'monetize'},member,403);
  await request('/wave1/storage-mode',{mode:'monetize'},first);
  await request('/wave1/storage-mode',{mode:'monetize'},first);
  const due=Number((await db.query('SELECT next_storage FROM wave1_companies WHERE corporation_id=$1',[a.id])).rows[0].next_storage);
  // Only game time moves. Balances, stock and invoices change through application code.
  await db.query("UPDATE wave1_clock SET epoch=clock_timestamp()-($1::bigint*interval '1 millisecond')",[due-15000]);
  assert.equal((await snapshot(first)).storedData,40);
  await db.query("UPDATE wave1_clock SET epoch=clock_timestamp()-($1::bigint*interval '1 millisecond')",[due+100]);
  const alpha=await snapshot(first), beta=await snapshot(second);
  assert.deepEqual([alpha.credits,alpha.storedData,alpha.externalData],['2535',35,20]);
  assert.deepEqual([beta.credits,beta.storedData,beta.externalData],['2490',45,20]);
  const concurrent=await Promise.all([snapshot(first),snapshot(first)]);
  for(const repeated of concurrent) assert.deepEqual(repeated,alpha);
  const entries=(await db.query('SELECT type,amount::text amount FROM economy_transactions WHERE corporation_id=$1 ORDER BY type,economy_transactions.amount',[a.id])).rows;
  assert.deepEqual(entries.map(row=>Number(row.amount)),[-6,-4,2500,45]);
  console.log('PASS: HTTP login by invitation, two independent companies, three starter nodes each, creation replay, membership and role checks. Alpha 2500 -> 2535, data 40 -> 35. Beta 2500 -> 2490, data 40 -> 45. Repeated settlement unchanged.');
  const raidPath='/wave1/training';
  const self=async()=>await request('/me',null,second);
  const initial=await self(), wallet=Number(initial.player.personalCredits);
  const cmd=async(action,other={})=>{
    const t=(await self()).wave.training;
    const body={action,version:t.version,...other};
    await request(raidPath,body,second);
    return body;
  };
  async function advanceTo(field) {
    const state=(await db.query('SELECT state FROM wave1_training WHERE corporation_id=$1',[b.id])).rows[0].state;
    assert.ok(Number.isSafeInteger(state[field]));
    await db.query("UPDATE wave1_clock SET epoch=clock_timestamp()-($1::bigint*interval '1 millisecond')",[state[field]+1]);
  }
  await request(raidPath,{action:'scan',version:0},member,403);
  await request(raidPath,{action:'memory'},second,409);
  await cmd('scan');
  assert.equal((await self()).wave.training.phase,'scanning');
  await advanceTo('due');
  await cmd('play');
  await request(raidPath,{action:'move',version:(await self()).wave.training.version,node:'EXIT'},second);
  assert.equal((await self()).wave.training.position,'START');
  let last;
  for(const node of ['A1','D1','G1','EXIT']) last=await cmd('move',{node});
  await request(raidPath,last,second);
  assert.equal(Number((await self()).player.personalCredits),wallet+600);
  await cmd('decode');
  await advanceTo('due');
  const begin=await cmd('transfer',{amount:10});
  await request(raidPath,begin,second);
  assert.equal((await self()).wave.reserved,10);
  await advanceTo('due');
  const delivered=await self();
  assert.equal(delivered.wave.training.personalData,undefined);
  assert.equal(delivered.wave.storedData,beta.storedData+10);
  assert.equal(delivered.wave.occupied,beta.storedData+10);
  assert.equal(delivered.wave.reserved,0);
  assert.equal(delivered.wave.training.allowance,20);
  assert.equal(Number(delivered.player.personalCredits),wallet+600);
  const requestId=randomUUID();
  await request(raidPath,{action:'request-memory',requestId},second);
  const approve={action:'approve-memory',requestId};
  await Promise.all([request(raidPath,approve,second),request(raidPath,approve,second)]);
  const bought=await self();
  assert.equal(Number(bought.player.personalCredits),wallet+300);
  assert.equal(bought.wave.training.cap,22);
  assert.equal(bought.wave.training.actions,delivered.wave.training.actions-1);
  assert.equal(bought.wave.training.memoryRequest.status,'approved');
  assert.equal(bought.wave.occupied,beta.storedData);
  assert.equal(bought.wave.credits,beta.credits);
  const source=(await db.query('SELECT stock FROM wave1_training_target')).rows[0];
  assert.equal(source.stock,20);
  console.log('PASS: L2 route, forged jump rejected, replay safe, solo +600 credits, target 30 to 20, corporate delivery +10, approved allocation -10, purchase -300 and -1 action, cap 22; treasury unchanged.');
  // Two further transfers exhaust the per-company training quota. Replays do not consume it.
  for(const left of [10,0]) {
    const transfer=await cmd('transfer',{amount:10});
    await advanceTo('due');
    await request(raidPath,transfer,second);
    assert.equal((await self()).wave.training.allowance,left);
  }
  const exhausted=(await self()).wave;
  await request(raidPath,{action:'transfer',version:exhausted.training.version,amount:10},second,409);
  assert.equal((await self()).wave.training.actions,exhausted.training.actions);
  const owner=initial.player.id;
  await request('/operator/wave1/netrunner',{corporationId:b.id,playerId:owner,allowed:false},admin);
  assert.equal((await self()).wave.training.phase,'known');
  assert.equal((await self()).wave.training.memory,true);
  console.log('PASS: rolling 30-data training quota, denial without action charge, access revoked, personal upgrade retained.');
  if(process.env.WAVE1_BROWSER_DRIVER) await browserRaid();
  await db.end();
  process.exit(0);
} catch(error) {
  console.error(error);
  process.exit(1);
}

async function browserRaid() {
  const {createRequire}=await import('node:module');
  const {chromium}=createRequire(import.meta.url)(process.env.WAVE1_BROWSER_DRIVER);
  await db.query("UPDATE wave1_clock SET epoch=epoch-interval '6 hours'");
  const corp=await company('Гамма');
  const login='gamma_owner', password=randomBytes(20).toString('hex');
  const {token}=await request('/operator/wave1/invitations',{corporationId:corp.id,username:login,role:'OWNER',netrunner:true},admin,201);
  const browser=await chromium.launch({executablePath:process.env.WAVE1_BROWSER_EXE,headless:true});
  try {
    const page=await browser.newPage();
    const errors=[];
    page.on('pageerror',err=>errors.push(err.message));
    page.on('response',r=>{if(r.url().includes('/api/v1/') && r.status()>=400) errors.push(r.status()+' '+new URL(r.url()).pathname);});
    await page.goto(origin+'/#invite='+token);
    await page.locator('#registerUsername').fill(login);
    await page.locator('#registerDisplayName').fill('Gamma owner');
    await page.locator('#registerPassword').fill(password);
    await page.locator('#registerPasswordConfirm').fill(password);
    await page.locator('#registerForm button').click();
    const option=action=>page.locator('#trainingRaid [data-command="'+action+'"]');
    async function advanceTimer() {
      const row=(await db.query('SELECT state FROM wave1_training WHERE corporation_id=$1',[corp.id])).rows[0];
      assert.ok(row.state.due);
      await db.query("UPDATE wave1_clock SET epoch=clock_timestamp()-($1::bigint*interval '1 millisecond')",[row.state.due+1]);
      await page.reload();
    }
    await option('scan').click();
    await page.getByText('Идёт разведка.',{exact:false}).waitFor();
    await advanceTimer();
    await option('play').click();
    for(const node of ['A1','D1','G1','EXIT']) await page.locator('#trainingRaid [data-node="'+node+'"]').click();
    await page.getByText(/Лично: 600 кредитов/).waitFor();
    await option('decode').click();
    await page.getByText(/Идёт расшифровка/).waitFor();
    await advanceTimer();
    await option('transfer').click();
    await page.getByText(/Зарезервировано 10/).waitFor();
    await advanceTimer();
    await page.getByText(/Доставлено 10/).waitFor();
    // Let the character recover normally to 20/20, then exercise the exact 19/22 acceptance case.
    await db.query("UPDATE wave1_clock SET epoch=epoch-interval '2 hours'");
    await page.reload();
    await page.locator('[data-tab="profile"]').click();
    await page.locator('#trainingMemory').getByText(/Действия: 20\/20/).waitFor();
    await page.locator('#trainingMemory [data-action="data-request"]').click();
    await page.locator('[data-tab="corporation"]').click();
    await page.locator('[data-command="approve-memory"]').click();
    await page.locator('[data-tab="profile"]').click();
    await page.getByText(/Установлена · предел 22 действия/).waitFor();
    await page.locator('#trainingMemory').getByText(/Действия: 19\/22/).waitFor();
    await db.query("UPDATE wave1_clock SET epoch=epoch-interval '45 minutes'");
    await page.reload();
    await page.locator('#trainingMemory').getByText(/Действия: 22\/22/).waitFor();
    assert.deepEqual(errors,[]);
    console.log('PASS: real browser registration, scan, legal route to EXIT, decode, transfer and purchase through Profile.');
  } finally {await browser.close();}
}
