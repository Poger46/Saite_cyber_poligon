import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {waveActions} from './wave1-test-actions.mjs';

const hour=3600000;
const cases={
  theft:{supports:0,beforeCash:2500,afterCash:2500,beforeStock:40,afterStock:30,old:1982,revised:1892,price:500,data:10},
  upkeep:{supports:1,beforeCash:1990,afterCash:1988,beforeStock:35,afterStock:35,old:904,revised:902,price:750,data:15}
};

const shortages={
  theft:{...cases.theft,beforeCash:2675,afterCash:2675,beforeStock:15,afterStock:5,old:1932,
    code:'CORPORATE_DATA_REQUIRED',original:'Недостаточно доступных корпоративных данных',
    message:'Не хватает 5 ед. данных (нужно 10, доступно 5).'},
  upkeep:{...cases.upkeep,beforeCash:751,afterCash:749,old:1,
    code:'NOT_ENOUGH_CREDITS',original:'Недостаточно кредитов в казне',
    message:'Не хватает 1 кр. (нужно 750, свободно 749).'}
};

const combinedShortage={
  ...shortages.theft,beforeCash:503,afterCash:497,
  message:'Не хватает 5 ед. данных (нужно 10, доступно 5). Не хватает 3 кр. (нужно 500, свободно 497).'
};

async function checkRefusal({context,page,url,headers,first,firstResponse,changed,me,click,expected,phase}) {
  const confirm=page.waitForResponse(r=>r.url()===url&&r.request().method()==='POST');
  await first.accept();
  const rejected=await confirm;
  const command=rejected.request().postDataJSON();
  const preview=await (await firstResponse).json();
  assert.equal(command.action,'confirm');
  assert.equal(command.quote,preview.quote);
  const message=phase==='installed'?expected.original:expected.message;
  const before=[changed.credits,changed.storedData,changed.training.actions,changed.supportCount,changed.reservedCredits];
  const check=async r=>{
    assert.equal(r.status(),409);
    const {error}=await r.json();
    assert.deepEqual([error.code,error.message],[expected.code,message]);
  };
  await check(rejected);
  await click;
  await page.locator('#notice[role="alert"]').getByText(message,{exact:true}).waitFor();
  await Promise.all([1,2].map(async()=>check(await context.request.post(url,{headers,data:command}))));
  await check(await context.request.post(url,{headers,data:command}));
  const after=await me();
  assert.deepEqual([after.credits,after.storedData,after.training.actions,after.supportCount,after.reservedCredits],before);
  const storageKey=await page.evaluate(id=>Object.keys(sessionStorage).find(k=>k.startsWith('wave-support:')&&sessionStorage.getItem(k)===id),command.requestId);
  assert.ok(storageKey);
  return {requestId:command.requestId,actions:after.training.actions,message,command,storageKey};
}

// The browser keeps the first confirmation open while the copy processes a scheduled game event.
export async function confirmAfterChange(context,origin,token,event,phase) {
  const shortage=event.startsWith('short-');
  const expected=event==='short-combined'?combinedShortage:shortage?shortages[event.slice(6)]:cases[event];
  const page=await context.newPage();
  const url=origin+'/api/v1/wave1/support';
  const headers={authorization:'Bearer '+token};
  const me=async()=>{
    const r=await fetch(origin+'/api/v1/me',{headers,signal:AbortSignal.timeout(6000)});
    assert.equal(r.status,200);
    return (await r.json()).wave;
  };
  const response=()=>page.waitForResponse(r=>r.url()===url&&r.request().method()==='POST');
  const dialog=()=>page.waitForEvent('dialog');
  const balanceInDialog=(prompt,amount)=>{
    const text=prompt.message().replace(/\s/g,'');
    assert.ok(text.includes('через24игровыхчаса—'+amount+'кр.'),prompt.message());
  };
  await page.goto(origin,{waitUntil:'domcontentloaded'});
  const firstDialog=dialog(),firstResponse=response();
  const click=page.locator('[data-action="wave-support"]').click({timeout:75000});
  click.catch(()=>{}); // The page can be closed by test cleanup while a dialog is open.
  const first=await firstDialog;
  if(shortage) assert.ok(first.message().includes('свободной казне: '+(expected.beforeCash-expected.price)+' кр.'));
  else balanceInDialog(first,expected.old);
  const before=await me();
  assert.deepEqual([Number(before.credits),before.storedData,before.supportCount],
    [expected.beforeCash,expected.beforeStock,expected.supports]);
  const deadline=Date.now()+45000;
  let changed;
  do {
    await delay(500);
    changed=await me();
    if(Number(changed.credits)===expected.afterCash && changed.storedData===expected.afterStock) break;
  } while(Date.now()<deadline);
  assert.deepEqual([Number(changed.credits),changed.storedData],[expected.afterCash,expected.afterStock]);
  if(shortage) return checkRefusal({context,page,url,headers,first,firstResponse,changed,me,click,expected,phase});
  const nextDialog=dialog(),nextResponse=response();
  await first.accept();
  const second=await nextDialog;
  balanceInDialog(second,expected.revised);
  const pending=await me();
  assert.deepEqual([Number(pending.credits),pending.storedData,pending.supportCount,pending.training.actions],
    [expected.afterCash,expected.afterStock,expected.supports,changed.training.actions]);
  const purchase=response();
  const outgoing=page.waitForRequest(r=>r.url()===url&&r.method()==='POST');
  await second.accept();
  const command=(await outgoing).postDataJSON();
  const repeat=()=>context.request.post(url,{headers,data:command});
  const replies=await Promise.all([purchase,repeat()]);
  for(const reply of replies) assert.equal(reply.status(),200);
  const [ui,retry]=await Promise.all(replies.map(r=>r.json()));
  // Chromium can defer reading response bodies while a native confirmation is open.
  const [initialReply,revisedReply]=await Promise.all([firstResponse,nextResponse]);
  const [initial,revised]=await Promise.all([initialReply.json(),revisedReply.json()]);
  assert.equal(initial.preview.budget.freeAtEnd,String(expected.old));
  assert.equal(revisedReply.request().postDataJSON().quote,initial.quote);
  assert.notEqual(revised.quote,initial.quote);
  assert.equal(revised.node_id,undefined);
  assert.equal(revised.preview.budget.freeAtEnd,String(expected.revised));
  assert.equal(command.quote,revised.quote);
  assert.equal(command.requestId,initialReply.request().postDataJSON().requestId);
  assert.deepEqual([ui.created,retry.created].sort(),[false,true]);
  assert.equal(ui.node_id,retry.node_id);
  const onceMore=await repeat();
  assert.equal(onceMore.status(),200);
  assert.deepEqual(await onceMore.json(),{node_id:ui.node_id,created:false});
  await click;
  return {node:ui.node_id,requestId:command.requestId,actions:pending.training.actions};
}

// Resume the refused attempt using its original per-player browser key.
export async function confirmRestocked(context,origin,token,{command,storageKey}) {
  const url=origin+'/api/v1/wave1/support';
  const headers={authorization:'Bearer '+token};
  const retry=body=>context.request.post(url,{headers,data:body});
  const inventory=async()=>{
    const reply=await context.request.get(origin+'/api/v1/me',{headers});
    assert.equal(reply.status(),200);
    const {wave}=await reply.json();
    return [Number(wave.credits),wave.storedData,wave.supportCount,wave.training.actions,wave.reservedCredits];
  };
  const before=await inventory();
  const stale=await retry(command);
  assert.equal(stale.status(),200);
  const updated=await stale.json();
  assert.ok(updated.preview);
  assert.notEqual(updated.quote,command.quote);
  assert.equal(updated.node_id,undefined);
  await context.addInitScript(({key,id})=>sessionStorage.setItem(key,id),{key:storageKey,id:command.requestId});
  const page=await context.newPage();
  await page.goto(origin,{waitUntil:'domcontentloaded'});
  const dialog=page.waitForEvent('dialog');
  const response=()=>page.waitForResponse(r=>r.url()===url&&r.request().method()==='POST');
  const preview=response();
  const click=page.locator('[data-action="wave-support"]').click();
  click.catch(()=>{});
  const prompt=await dialog;
  const {freeAfter,price,data,dayCost,budget}=updated.preview;
  assert.equal(price,500);
  assert.equal(data,10);
  assert.equal(Number(freeAfter),before[0]-price);
  assert.equal(budget.freeAtEnd,String(Number(freeAfter)+budget.revenue-budget.paidUpkeep-Number(budget.paidDebts)));
  for(const line of [`за ${price} кр. и ${data} данных`,`свободной казне: ${freeAfter} кр.`,
    `игровых часа: ${dayCost} кр.`,`24 игровых часа — ${budget.freeAtEnd} кр.`,
    `Выручка хранилищ +${budget.revenue} кр., оплата содержания −${budget.paidUpkeep} кр.`])
    assert.ok(prompt.message().includes(line),prompt.message());
  assert.deepEqual(await inventory(),before);
  const accepted=response();
  const outgoing=page.waitForRequest(r=>r.url()===url&&r.method()==='POST');
  await prompt.accept();
  const confirmation=(await outgoing).postDataJSON();
  assert.deepEqual(confirmation,{requestId:command.requestId,action:'confirm',quote:updated.quote});
  const replies=await Promise.all([accepted,retry(confirmation)]);
  for(const r of replies) assert.equal(r.status(),200);
  const [a,b]=await Promise.all(replies.map(r=>r.json()));
  assert.deepEqual([a.created,b.created].sort(),[false,true]);
  assert.ok(a.node_id);
  assert.equal(a.node_id,b.node_id);
  const again=await retry(confirmation);
  assert.equal(again.status(),200);
  assert.deepEqual(await again.json(),{created:false,node_id:a.node_id});
  await click;
  const first=await preview;
  assert.deepEqual(first.request().postDataJSON(),{requestId:command.requestId,action:'preview'});
  assert.deepEqual(await first.json(),updated);
  assert.deepEqual(await inventory(),[before[0]-price,before[1]-data,before[2]+1,before[3]-1,before[4]]);
  return {budget,freeAfter,dayCost,node:a.node_id};
}

async function checkSecondDay({db,view,jump,owner,id,dayStart,start,fees,request,route}) {
  const forecast=start.recovery.storageForecast;
  assert.deepEqual([start.credits,start.reservedCredits,start.storedData,start.online,Number(start.debt)],['54','0',0,true,0]);
  assert.equal(forecast.reason,'upkeep');
  const nodes=start.recovery.nodes;
  const schedule=[];
  for(const node of nodes) {
    assert.equal(node.on,true);
    for(let i=0;i<24;i++) schedule.push({id:node.id,kind:node.kind,at:node.due+i*hour,fee:fees[node.kind]});
  }
  schedule.sort((a,b)=>a.at-b.at);
  let cash=54;
  const missed=schedule.find(bill=>{
    if(cash<bill.fee) return true;
    cash-=bill.fee;
    return false;
  });
  assert.ok(missed);
  assert.equal(forecast.disconnectAt,missed.at);
  const {rows:baseline}=await db.query('SELECT id FROM economy_transactions WHERE corporation_id=$1',[id]);
  const entries=async()=>(await db.query(`SELECT t.type,t.amount::int AS amount,t.balance_after::int AS balance,
    m.kind,t.idempotency_key FROM economy_transactions t LEFT JOIN wave1_meter m ON m.node_id=t.entity_id
    WHERE t.corporation_id=$1 AND NOT (t.id=ANY($2::uuid[])) ORDER BY t.created_at`,[id,baseline.map(r=>r.id)])).rows;
  await jump(missed.at-10000);
  const before=await view(owner);
  assert.ok(before.online&&before.recovery.nodes.every(n=>n.on));
  assert.equal(Number(before.debt),0);
  assert.ok(before.recovery.storageForecast.now<missed.at);
  await jump(missed.at);
  const off=await view(owner);
  assert.ok(!off.online&&off.recovery.nodes.every(n=>!n.on));
  assert.equal(Number(off.debt),missed.fee);
  assert.equal(Number(off.credits),cash);
  const caseId=off.auction.caseId;
  assert.equal(off.auction.state,'awaiting');
  assert.equal(Number(off.auction.due)-7*24*hour,missed.at);
  const first=(await entries()).filter(e=>e.type==='UPKEEP_DEBT');
  assert.deepEqual(first.map(e=>e.idempotency_key),[`wave1:${missed.id}:UPKEEP_DEBT:${missed.at}`]);
  // Once stopped each node still owes whole credits earned since its last bill.
  const finalBills=[];
  for(const node of nodes) {
    const nextDue=schedule.find(b=>b.id===node.id&&b.at>missed.at).at;
    const earned=Math.floor((missed.at-(nextDue-hour))*fees[node.kind]/hour);
    if(earned) finalBills.push({id:node.id,kind:node.kind,at:nextDue,fee:earned});
  }
  const bills=schedule.filter(b=>b.at<=missed.at).concat(finalBills.sort((a,b)=>a.at-b.at));
  let remaining=54,debt=0;
  const expected=new Map();
  for(const b of bills) {
    const paid=remaining>=b.fee;
    if(paid) remaining-=b.fee; else debt+=b.fee;
    const type=paid?'NODE_UPKEEP':'UPKEEP_DEBT';
    expected.set(`wave1:${b.id}:${type}:${b.at}`,{amount:paid?-b.fee:0,balance:remaining});
  }
  await jump(dayStart+24*hour);
  const end=await view(owner);
  assert.ok(!end.online&&end.recovery.nodes.length===3&&end.recovery.nodes.every(n=>!n.on));
  assert.equal(end.auction.caseId,caseId);
  assert.equal(end.auction.state,'awaiting');
  assert.deepEqual([Number(end.credits),Number(end.debt),end.storedData],[remaining,debt,0]);
  const ledger=await entries();
  assert.equal(ledger.length,expected.size);
  for(const {idempotency_key,amount,balance} of ledger) {
    assert.deepEqual({amount,balance},expected.get(idempotency_key),idempotency_key);
    expected.delete(idempotency_key);
  }
  assert.equal(expected.size,0);
  console.log(`PASS support release day48: t+ms=${missed.at-dayStart}, forecast=${forecast.disconnectAt}, actual=${Number(off.auction.due)-7*24*hour}, first=${missed.kind} fee=${missed.fee} cash=${cash} initialDebt=${off.debt}; closing bills=${JSON.stringify(finalBills.map(b=>({kind:b.kind,fee:b.fee,offset:b.at-dayStart})))}, paid=${54-remaining}, end cash=${remaining}, debt=${debt}; all three offline, unpaid entries=${ledger.filter(e=>e.type==='UPKEEP_DEBT').length}`);
  const {checkGatewayRestart}=await import('./wave1-gateway-restart-cases.mjs');
  await checkGatewayRestart({db,view,jump,request,owner,id,start:end,fees,route});

}

async function checkRestockedDay({db,view,jump,owner,id,purchase,request,route}) {
  const {budget}=purchase;
  assert.deepEqual([purchase.freeAfter,budget.revenue,budget.paidUpkeep,budget.freeAtEnd,budget.unpaid],['27',315,288,'54','0']);
  const meters=async()=>(await db.query(`SELECT node_id,kind,due_ms,running_since IS NOT NULL AS running
    FROM wave1_meter WHERE corporation_id=$1 ORDER BY kind`,[id])).rows;
  const starting=await meters();
  assert.deepEqual(starting.map(m=>m.kind),['gpu','storage','support']);
  const support=starting.find(m=>m.kind==='support');
  assert.equal(support.node_id,purchase.node);
  const boughtAt=Number(support.due_ms)-hour;
  const fees={gpu:6,storage:4,support:2};
  const baseline=(await db.query('SELECT id FROM economy_transactions WHERE corporation_id=$1',[id])).rows.map(r=>r.id);
  const {rows:[storage]}=await db.query('SELECT storage_id,next_storage FROM wave1_companies WHERE corporation_id=$1',[id]);
  const expected=new Map();
  for(let h=1;h<=24;h++) {
    await jump(boughtAt+h*hour);
    const state=await view(owner);
    const current=await meters();
    assert.equal(state.online,true,`offline at hour ${h}`);
    assert.equal(Number(state.debt),0,`debt at hour ${h}`);
    assert.equal(state.supportCount,1);
    assert.deepEqual(current,starting.map(m=>({...m,running:true,due_ms:String(Number(m.due_ms)+h*hour)})),`meter state at hour ${h}`);
    const sales=Math.min(h,7);
    assert.equal(Number(state.credits)-Number(state.reservedCredits),27+45*sales-12*h,`cash at hour ${h}`);
    assert.equal(state.storedData,35-5*sales,`data at hour ${h}`);
    for(const m of starting) expected.set(`wave1:${m.node_id}:NODE_UPKEEP:${Number(m.due_ms)+(h-1)*hour}`,-fees[m.kind]);
    if(h<=7) expected.set(`wave1:${storage.storage_id}:STORAGE_INCOME:${Number(storage.next_storage)+(h-1)*hour}`,45);
  }
  const {rows}=await db.query(`SELECT idempotency_key,type,amount::int AS amount FROM economy_transactions
    WHERE corporation_id=$1 AND NOT (id=ANY($2::uuid[]))`,[id,baseline]);
  assert.equal(rows.length,expected.size);
  for(const entry of rows) {
    assert.equal(entry.amount,expected.get(entry.idempotency_key),entry.idempotency_key);
    expected.delete(entry.idempotency_key);
  }
  assert.equal(expected.size,0);
  const total=type=>rows.filter(r=>r.type===type).reduce((sum,r)=>sum+r.amount,0);
  const revenue=total('STORAGE_INCOME'), upkeep=-total('NODE_UPKEEP');
  const end=await view(owner);
  assert.deepEqual([revenue,upkeep,end.credits,end.reservedCredits],[budget.revenue,budget.paidUpkeep,budget.freeAtEnd,'0']);
  console.log(`PASS support release day24: 24 hourly checks online, three running meters, seven sales +${revenue}; 72 paid bills -${upkeep} (GPU 144, storage 96, support 48); debt 0, end free ${end.credits}, stored ${end.storedData}`);
  await checkSecondDay({db,view,jump,owner,id,dayStart:boughtAt+24*hour,start:end,fees,request,route});
}

export async function checkSupportRequote({db,request,company,invite,origin,browserRun}) {
  const {view,one,jump,due,cmd,access}=waveActions(db,request);
  const phase=process.env.SUPPORT_TEST_PHASE??'requote';
  const shortage=phase!=='requote';
  const autoRecovery=phase.startsWith('release-auto');
  const scenarios=autoRecovery?{combined:combinedShortage}:phase==='release'?{...shortages,combined:combinedShortage}:shortage?shortages:cases;
  for(const [event,e] of Object.entries(scenarios)) {
    const includesTheft=event==='theft'||event==='combined';
    const org=await company('Requote '+event+' '+randomUUID());
    const owner=await invite(org,'q'+randomUUID().replaceAll('-','').slice(0,20),'OWNER');
    let at;
    if(includesTheft) {
      const other=await company('Requote rival '+randomUUID());
      const runner=await invite(other,'r'+randomUUID().replaceAll('-','').slice(0,20),'OWNER',true);
      await db.query('UPDATE wave1_companies SET born_ms=born_ms-$2 WHERE corporation_id=ANY($1::uuid[])',[[org.id,other.id],8*24*hour]);
      await request('/wave1/storage-mode',{mode:'monetize'},owner);
      if(shortage) {
        const {next_storage}=await one('SELECT next_storage FROM wave1_companies WHERE corporation_id=$1',[org.id]);
        await jump(Number(next_storage)+4*hour+100);
        await view(owner); // Five normal sales leave 15 units before the theft.
      }
      const {gateway_id}=await one('SELECT gateway_id FROM wave1_companies WHERE corporation_id=$1',[org.id]);
      // This scenario starts with a previously discovered target.
      await db.query('INSERT INTO node_discoveries(corporation_id,node_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[other.id,gateway_id]);
      await request('/incidents',{targetNodeId:gateway_id,version:(await view(runner)).training.version},runner);
      await jump(await due(other));await access(other,runner);
      await cmd(runner,'transfer',{amount:10});
      at=await due(other);
    } else {
      const {next_bill}=await one('SELECT next_bill FROM wave1_companies WHERE corporation_id=$1',[org.id]);
      await jump(Number(next_bill)-3*hour/4);
      const support=await request('/wave1/support',{requestId:randomUUID()},owner);
      if(shortage) await db.query('UPDATE corporations SET credits=761 WHERE id=$1',[org.id]); // Starting fixture for the two upcoming bills.
      at=Number((await one('SELECT next_bill FROM wave1_support WHERE node_id=$1',[support.node_id])).next_bill);
    }
    await jump(at-30000);
    if(event==='combined') {
      // Align one full GPU billing period with the pending transfer on this QA company.
      await view(owner);
      await db.query('UPDATE corporations SET credits=$2 WHERE id=$1',[org.id,e.beforeCash]);
      const meter=await db.query(`UPDATE wave1_meter SET due_ms=$2,running_since=$3,accrued=0
        WHERE corporation_id=$1 AND kind='gpu'`,[org.id,at,at-hour]);
      assert.equal(meter.rowCount,1);
    }
    const start=await view(owner);
    assert.deepEqual([Number(start.credits),start.storedData,start.supportCount],[e.beforeCash,e.beforeStock,e.supports]);
    const receipt=await browserRun({scenario:(shortage?'support-short-':'support-')+event,phase,origin,token:owner});
    const result=await view(owner);
    if(includesTheft) {
      const loss=await one("SELECT count(*)::int AS n,sum(amount)::int AS units FROM wave1_training_events WHERE source_id=$1 AND kind='TRANSFER' AND game_ms=$2",[org.id,at]);
      assert.deepEqual(loss,{n:1,units:10});
    }
    if(event==='upkeep'||event==='combined') {
      const bill=await one(`SELECT count(*)::int AS n,sum(amount)::int AS fee FROM economy_transactions
        WHERE corporation_id=$1 AND type='NODE_UPKEEP' AND idempotency_key LIKE $2`,[org.id,'%:'+at]);
      assert.deepEqual(bill,{n:1,fee:event==='combined'?-6:-2});
    }
    if(shortage) {
      assert.deepEqual([Number(result.credits),result.storedData,result.training.actions,result.supportCount],
        [e.afterCash,e.afterStock,receipt.actions,e.supports]);
      const audit=await one(`SELECT
        (SELECT count(*)::int FROM wave1_support WHERE corporation_id=$1 AND request_id=$2) AS nodes,
        (SELECT count(*)::int FROM nodes WHERE corporation_id=$1) AS fleet,
        (SELECT count(*)::int FROM economy_transactions WHERE corporation_id=$1 AND type='SERVER_PURCHASE') AS purchases,
        (SELECT count(*)::int FROM wave1_recovery_receipts WHERE corporation_id=$1 AND request_id=$2) AS receipts,
        (SELECT coalesce(sum(corporate_remaining),0)::int FROM wave1_training_events WHERE corporation_id=$1) AS inventory`,
        [org.id,receipt.requestId]);
      assert.deepEqual(audit,{nodes:0,fleet:3+e.supports,purchases:e.supports,receipts:0,inventory:e.afterStock});
      console.log(`PASS support ${phase} ${event}: available ${result.credits} credits / ${result.storedData} data, price ${e.price}/${e.data}, four refusals, no new node, charge, action or receipt. UI: ${receipt.message}`);
      if(event==='combined') {
        await request('/wave1/storage-mode',{mode:'accumulate'},owner);
        const {next_storage}=await one('SELECT next_storage FROM wave1_companies WHERE corporation_id=$1',[org.id]);
        await jump(Number(next_storage)+7*hour+100);
        const stocked=await view(owner);
        assert.equal(stocked.storedData,e.afterStock+40);
        await request('/wave1/recovery',{action:'sell',amount:110,requestId:randomUUID()},owner);
        await request('/wave1/storage-mode',{mode:'monetize'},owner);
        const funded=await view(owner);
        assert.equal(Number(funded.credits),Number(stocked.credits)+110);
        const purchase=await browserRun({scenario:'support-restocked',origin,token:owner,
          attempt:{command:receipt.command,storageKey:receipt.storageKey}});
        const end=await view(owner);
        const audit=await one(`SELECT
          (SELECT count(*)::int FROM nodes WHERE corporation_id=$1) AS fleet,
          (SELECT count(*)::int FROM wave1_support WHERE corporation_id=$1 AND node_id=$2 AND request_id=$3) AS bought,
          (SELECT count(*)::int FROM economy_transactions WHERE corporation_id=$1 AND type='SERVER_PURCHASE') AS charges,
          (SELECT sum(amount)::int FROM economy_transactions WHERE entity_id=$2 AND type='SERVER_PURCHASE') AS paid,
          (SELECT count(*)::int FROM wave1_recovery_receipts WHERE corporation_id=$1 AND request_id=$3) AS receipts,
          (SELECT sum(corporate_remaining)::int FROM wave1_training_events WHERE corporation_id=$1) AS stock`,
          [org.id,purchase.node,receipt.requestId]);
        assert.deepEqual(audit,{fleet:4,bought:1,charges:1,paid:-500,receipts:1,stock:funded.storedData-10});
        assert.deepEqual([end.credits,end.storedData,end.supportCount,end.training.actions],
          [String(Number(funded.credits)-500),funded.storedData-10,1,funded.training.actions-1]);
        console.log(`PASS support release restocked: funded ${funded.credits} credits / ${funded.storedData} data, free after ${purchase.freeAfter}, upkeep/day ${purchase.dayCost}, budget ${JSON.stringify(purchase.budget)}, final ${end.credits}/${end.storedData}, one node, charge, action and receipt across three confirmations`);
        await checkRestockedDay({db,view,jump,owner,id:org.id,purchase,request,route:autoRecovery?phase.slice('release-'.length):'manual'});
      }
      continue;
    }
    assert.deepEqual([Number(result.credits),result.storedData,result.supportCount,result.training.actions],
      [e.afterCash-e.price,e.afterStock-e.data,e.supports+1,receipt.actions-1]);
    const counts=await one(`SELECT
      (SELECT count(*)::int FROM wave1_support WHERE corporation_id=$1 AND request_id=$2 AND node_id=$3) AS nodes,
      (SELECT count(*)::int FROM economy_transactions WHERE corporation_id=$1 AND type='SERVER_PURCHASE') AS purchases,
      (SELECT sum(amount)::int FROM economy_transactions WHERE entity_id=$3 AND type='SERVER_PURCHASE') AS amount,
      (SELECT count(*)::int FROM wave1_recovery_receipts WHERE corporation_id=$1 AND request_id=$2) AS receipts`,
      [org.id,receipt.requestId,receipt.node]);
    assert.deepEqual(counts,{nodes:1,purchases:e.supports+1,amount:-e.price,receipts:1});
    const firstBill=await one('SELECT next_bill FROM wave1_support WHERE node_id=$1',[receipt.node]);
    await jump(Number(firstBill.next_bill)+23*hour+100);
    const end=await view(owner);
    assert.equal(Number(end.credits)-Number(end.reservedCredits),e.revised);
    console.log(`PASS support requote ${event}: first ${e.old}, revised ${e.revised}, day-end ${end.credits}; after purchase ${result.credits} credits, ${result.storedData} data; one new server, charge, receipt and action`);
  }
}
