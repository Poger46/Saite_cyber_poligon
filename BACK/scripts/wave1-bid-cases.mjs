import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import {withdraw,depositCorporate} from '../src/storage-lots.mjs';

export async function checkBids({db,request,company,invite,origin,dropBidBeforeDelivery}) {
  const H=3600000;
  const one=async(s,args=[])=>(await db.query(s,args)).rows[0];
  const jump=ms=>db.query("UPDATE wave1_clock SET epoch=clock_timestamp()-$1::bigint*interval '1 millisecond'",[ms]);
  async function setup() {
    const org=await company('AU '+randomUUID());
    const token=await invite(org,'a'+randomUUID().replaceAll('-','').slice(0,20),'OWNER');
    const me=async()=>(await request('/me',null,token)).wave;
    await me();return {id:org.id,token,me};
  }
  async function offer(who,lot,amount,status=200,key=randomUUID(),action='bid') {
    const payload={requestId:key,lotId:lot,amount:String(amount)};
    if(action==='bid-preview') return request('/wave1/bids',{...payload,action},who.token,status);
    const quote=await request('/wave1/bids',{...payload,action:'bid-preview'},who.token,[200,409]);
    return request('/wave1/bids',{...payload,action,forecastToken:quote.forecastToken},who.token,status);
  }
  const action=(who,cmd,body={},status=200)=>request('/wave1/recovery',{action:cmd,requestId:randomUUID(),...body},who.token,status);
  async function sell(org,quantity) {
    await request('/wave1/support',{requestId:randomUUID()},org.token);
    const stock=await org.me();
    await withdraw(db,org.id,stock.storedData-quantity);
    await db.query('UPDATE wave1_companies SET stored_data=$2,debt=10,online=false WHERE corporation_id=$1',[org.id,quantity]);
    await db.query('UPDATE wave1_meter SET running_since=NULL,accrued=0 WHERE corporation_id=$1',[org.id]);
    const placed=await action(org,'publish',{caseId:(await org.me()).auction.caseId});
    return one('SELECT * FROM wave1_auction_lots WHERE id=$1',[placed.lotId]);
  }
  const seller=await setup(),seller2=await setup(),a=await setup(),b=await setup(),c=await setup();
  const reserve=async org=>BigInt((await one('SELECT reserved_credits FROM wave1_companies WHERE corporation_id=$1',[org.id])).reserved_credits);
  const cash=async org=>BigInt((await one('SELECT credits FROM corporations WHERE id=$1',[org.id])).credits);
  // Isolate investment cash flows from ordinary operating income and upkeep.
  for(const buyer of [a,b,c]) {
    await db.query('UPDATE wave1_meter SET running_since=NULL,accrued=0 WHERE corporation_id=$1',[buyer.id]);
    await db.query('UPDATE wave1_companies SET online=false WHERE corporation_id=$1',[buyer.id]);
  }
  await db.query('UPDATE corporations SET credits=250 WHERE id=$1',[a.id]);
  const bStock=(await b.me()).storedData;
  await depositCorporate(db,b.id,100-bStock,0,'QA_OPENING');
  await db.query('UPDATE wave1_companies SET stored_data=100 WHERE corporation_id=$1',[b.id]);
  const l=await sell(seller,7);
  await jump(Number(l.opened_ms)+2*H);
  const other=await sell(seller2,4);
  await offer(seller,l.id,100,409);
  // First accepted offer on the lot. There is no preceding winning bid or reserve to release.
  const snapshot=async()=>one(`SELECT c.credits,w.reserved_credits,l.leader,l.price,
    (SELECT count(*)::int FROM wave1_bids WHERE lot=l.id) AS bids
    FROM corporations c JOIN wave1_companies w ON w.corporation_id=c.id
    CROSS JOIN wave1_auction_lots l WHERE c.id=$1 AND l.id=$2`,[a.id,other.id]);
  const before=await snapshot();
  assert.deepEqual([before.credits,before.reserved_credits,before.leader,before.price,before.bids],['250','0',null,'0',0]);
  const job={origin,token:a.token,lot:other.id,amount:'100'};
  const withTabs=process.env.WAVE1_TWO_TAB_BRIDGE==='1' || !!process.env.WAVE1_BROWSER_DRIVER;
  async function browserRun(scenario) {
    if(process.env.WAVE1_TWO_TAB_BRIDGE==='1') {
      const {createInterface}=await import('node:readline/promises');
      const control=createInterface({input:process.stdin,terminal:false});
      try {
        const answer=control.question('',{signal:AbortSignal.timeout(90000)});
        console.log('QA_TWO_TABS '+JSON.stringify(scenario));
        return JSON.parse(await answer);
      } finally {control.close();}
    }
    const {twoTabRetry}=await import('./wave1-two-tabs.mjs');
    return twoTabRetry(scenario);
  }
  let result;
  if(withTabs) result=await browserRun(job);
  else {
    const input={requestId:randomUUID(),amount:'100',lotId:other.id,companyId:a.id};
    const quote=await request('/wave1/bids',{...input,action:'bid-preview'},a.token);
    const command={...input,action:'bid',forecastToken:quote.forecastToken};
    await dropBidBeforeDelivery(a.id,command);
    const [first,second]=await Promise.all([1,2].map(()=>request('/wave1/bids',command,a.token)));
    assert.deepEqual(first,second);
    result=first;
  }
  const after=await snapshot();
  assert.deepEqual([after.credits,after.reserved_credits,after.leader,after.price,after.bids],['250','100',a.id,'100',1]);
  const saved=(await one('SELECT receipt FROM wave1_bids WHERE company=$1 AND lot=$2 AND request_id=$3',
    [a.id,other.id,result.requestId])).receipt;
  assert.equal(saved.accepted,true);
  assert.deepEqual([saved.amount,saved.free,saved.now],[result.amount,result.free,result.now]);
  assert.equal(saved.free,'150');
  console.log('PASS concurrent first acceptance: one bid, one reserve 0 -> 100, treasury 250, free 150, matching receipt');
  if(process.env.WAVE1_TWO_TAB_BRIDGE==='1' || process.env.WAVE1_BROWSER_DRIVER)
    console.log('PASS two browser tabs: initial request dropped before delivery, unchanged forecast, simultaneous identical retries, two matching receipts');

  if(withTabs) {
    await db.query('UPDATE corporations SET credits=250 WHERE id=$1',[c.id]);
    // The second buyer also leads another lot for 100. Only the new reserve may be added.
    const scenarios=[
      {buyer:c,amount:'60',price:'50',final:'60',beforeReserve:'0',free:'190',last:'180',label:'keep amount'},
      {buyer:a,amount:'61',price:'99',final:'100',beforeReserve:'100',free:'50',last:'30',label:'replace amount'}
    ];
    for(const trial of scenarios) {
      const {buyer,price,amount,beforeReserve,free}=trial;
      const initial=await one('SELECT count(*)::int AS n FROM wave1_bids WHERE company=$1 AND lot=$2',[buyer.id,l.id]);
      assert.equal(initial.n,0);assert.equal(await reserve(buyer),BigInt(beforeReserve));
      const receipt=await browserRun({origin,token:buyer.token,lot:l.id,amount,change:{token:b.token,price,beforeReserve,free}});
      const rows=await db.query('SELECT request_id,receipt FROM wave1_bids WHERE company=$1 AND lot=$2',[buyer.id,l.id]);
      assert.equal(rows.rowCount,1);
      const stored=rows.rows[0].receipt;
      assert.deepEqual([stored.accepted,rows.rows[0].request_id,stored.amount,stored.free,stored.now],
        [true,receipt.requestId,trial.final,free,receipt.now]);
      assert.deepEqual([stored.forecast.at(-1).available,stored.forecast.at(-1).caseDebt],[trial.last,'0']);
      assert.deepEqual(await one('SELECT leader,price FROM wave1_auction_lots WHERE id=$1',[l.id]),{leader:buyer.id,price:trial.final});
      assert.equal(await cash(buyer),250n);assert.equal(await reserve(buyer),BigInt(beforeReserve)+BigInt(trial.final));
      assert.equal(await reserve(b),0n);
      console.log('PASS repriced tabs '+trial.label+': competitor '+price+', confirmed '+trial.final+' once; free '+free+', after debts '+trial.last+', case 0, same receipt');
    }
  } else await offer(a,l.id,100);
  assert.equal(await reserve(a),200n);
  // A stopped GPU has earned one full fee. Its final invoice falls between two confirmations.
  const due=Number(other.opened_ms)+H/2;
  await db.query("UPDATE wave1_meter SET due_ms=$2,accrued=$3 WHERE corporation_id=$1 AND kind='gpu'",[a.id,due,6*H]);
  const intent={requestId:randomUUID(),lotId:other.id,amount:'101'};
  const review=(input=intent)=>request('/wave1/bids',{...input,action:'bid-preview'},a.token);
  const confirm=(quote,status,input=intent)=>request('/wave1/bids',{...input,action:'bid',forecastToken:quote?.forecastToken},a.token,status);
  const submitted=async()=>(await one('SELECT count(*)::int AS n FROM wave1_bids WHERE request_id=$1',[intent.requestId])).n;
  const initial=await review();
  assert.equal(initial.free,'49');
  assert.equal((await confirm(null,409)).error.code,'BID_PREVIEW_CHANGED');
  const receiptKey=randomUUID(),input={companyId:b.id,requestId:receiptKey,lotId:l.id,amount:'110'};
  const quote=await request('/wave1/bids',{...input,action:'bid-preview'},b.token);
  const original={...input,action:'bid',forecastToken:quote.forecastToken};
  const retry=()=>request('/wave1/bids',original,b.token);
  // Forward the real request and cut only the downstream connection after the upstream commit.
  let upstreamStatus;
  const cut=createServer(async(req,res)=>{
    try {
      const chunks=[];
      for await(const chunk of req) chunks.push(chunk);
      const upstream=await fetch(origin+'/api/v1/wave1/bids',{method:'POST',
        headers:{authorization:req.headers.authorization,'content-type':'application/json'},body:Buffer.concat(chunks)});
      upstreamStatus=upstream.status;
      await upstream.arrayBuffer();
    } finally {res.destroy();}
  });
  const treasury=await cash(b);
  await new Promise(resolve=>cut.listen(0,'127.0.0.1',resolve));
  try {
    await assert.rejects(fetch('http://127.0.0.1:'+cut.address().port,{method:'POST',headers:{authorization:'Bearer '+b.token,
      'content-type':'application/json'},body:JSON.stringify(original)}),TypeError);
  } finally {await new Promise(resolve=>cut.close(resolve));}
  assert.equal(upstreamStatus,200);
  const stored=async()=>(await db.query('SELECT receipt FROM wave1_bids WHERE company=$1 AND request_id=$2',[b.id,receiptKey])).rows;
  const [record]=await stored();
  assert.equal(record.receipt.accepted,true);assert.equal(record.receipt.requestId,receiptKey);
  assert.equal(await reserve(b),110n);assert.equal(await cash(b),treasury);
  const copies=await Promise.all([retry(),retry()]);
  assert.deepEqual(copies,[record.receipt,record.receipt]);assert.equal((await stored()).length,1);
  assert.equal(await reserve(a),100n);assert.equal(await cash(a),250n);
  assert.equal(await reserve(b),110n);assert.equal(await cash(b),treasury);
  console.log('PASS dropped bid response: upstream committed 110, client disconnected before headers; two retries, one receipt, reserve 110, treasury unchanged');
  const stale=await confirm(initial,409);
  assert.equal(stale.error.code,'BID_PREVIEW_CHANGED');
  assert.equal(stale.preview.free,'149');
  assert.deepEqual(initial.forecast.flatMap(p=>p.lots),[l.id,other.id]);
  assert.deepEqual(stale.preview.forecast.flatMap(p=>p.lots),[other.id]);
  assert.equal(await reserve(a),100n);assert.equal(await submitted(),0);
  assert.equal((await one('SELECT price FROM wave1_auction_lots WHERE id=$1',[other.id])).price,'100');
  console.log('PASS reconfirm outbid: free 49 -> 149; other lot removed, original reserve 100, no new bid');
  const expensive={...intent,requestId:randomUUID(),amount:'249'},nearLimit=await review(expensive);
  assert.equal(nearLimit.free,'1');
  await jump(due+50);
  const billed=await confirm(stale.preview,409);
  assert.equal(billed.error.code,'BID_PREVIEW_CHANGED');assert.equal(billed.preview.free,'143');
  assert.equal(await cash(a),244n);assert.equal(await reserve(a),100n);assert.equal(await submitted(),0);
  assert.equal((await confirm(nearLimit,409,expensive)).error.code,'BID_FUNDS');
  assert.equal((await confirm(initial,409)).preview.forecastToken,billed.preview.forecastToken);
  const decisions=await Promise.all([confirm(billed.preview,200),confirm(billed.preview,200)]);
  assert.deepEqual(decisions[0],decisions[1]);assert.equal(await submitted(),1);assert.equal(await reserve(a),101n);
  console.log('PASS reconfirm upkeep: invoice 6, free 149 -> 143, cash 244; duplicate confirmation reserves 101 once; 249 refused');
  const prepared=async(org,lot,amount)=>{
    const input={requestId:randomUUID(),lotId:lot,amount:String(amount)};
    const quote=await request('/wave1/bids',{...input,action:'bid-preview'},org.token);
    const command={...input,companyId:org.id,action:'bid',forecastToken:quote.forecastToken};
    return {input,quote,command,submit:(status)=>request('/wave1/bids',command,org.token,status)};
  };
  const lower=await prepared(c,l.id,111),higher=await prepared(c,l.id,125);
  assert.equal(lower.quote.market.minimum,'111');
  const beforeUndelivered=await cash(c);
  await dropBidBeforeDelivery(c.id,lower.command);
  await dropBidBeforeDelivery(c.id,higher.command);
  if(process.env.WAVE1_BROWSER_DRIVER) {
    await checkBrowserRetry(origin,c.token,l.id,'111',{
      change:()=>checkBrowserRetry(origin,b.token,l.id,'115'),minimum:'116'
    });
  }
  else await offer(b,l.id,115);
  assert.equal(await reserve(b),115n);
  const moved=await lower.submit(409);
  assert.deepEqual([moved.error.code,moved.market.minimum,moved.market.price,moved.market.leader],['BID_RANGE','116','115',b.id]);
  const valid=await higher.submit(409);
  assert.deepEqual([valid.error.code,valid.preview.market.minimum,valid.preview.amount],['BID_PREVIEW_CHANGED','116','125']);
  assert.equal(await reserve(c),0n);
  assert.equal((await one('SELECT count(*)::int AS n FROM wave1_bids WHERE request_id=ANY($1)',[[lower.input.requestId,higher.input.requestId]])).n,0);
  assert.equal(await cash(c),beforeUndelivered);
  assert.equal(valid.preview.accepted,undefined);
  assert.notEqual(valid.preview.forecastToken,higher.quote.forecastToken);
  const revised=await prepared(c,l.id,116);
  assert.equal(revised.quote.market.minimum,'116');assert.equal(await reserve(c),0n);
  await revised.submit(200);assert.equal(await reserve(c),116n);assert.equal(await reserve(b),0n);
  assert.notEqual(revised.input.requestId,lower.input.requestId);
  assert.equal((await one('SELECT count(*)::int AS n FROM wave1_bids WHERE request_id=$1',[revised.input.requestId])).n,1);
  assert.equal(await cash(c),beforeUndelivered);
  console.log('PASS undelivered repriced: zero original records/reserves; retry 111 gets minimum 116, retry 125 gets new preview; only confirmed replacement 116 reserved');
  assert.deepEqual(await retry(),record.receipt);assert.equal(await reserve(b),0n);
  assert.equal(await reserve(c),116n);assert.equal(await cash(b),treasury);
  const conflict=await request('/wave1/bids',{...original,amount:'111'},b.token,409);
  assert.equal(conflict.error.code,'REPLAY_CONFLICT');assert.equal((await stored()).length,1);
  console.log('PASS lost receipt after outbid: original 110 accepted, reserve zero, competing 116 preserved');

  console.log('PASS same lot repriced: 111 -> minimum 116 after leader 115; legal 125 needs fresh review; only confirmed 116 reserved');

  const race=await Promise.all([offer(c,l.id,120,[200,409]),offer(b,l.id,120,[200,409])]);
  assert.equal(race.filter(x=>x.error?.code==='BID_RANGE').length,1);
  assert.equal((await one("SELECT count(*)::int AS n FROM wave1_bids WHERE lot=$1 AND amount=120",[l.id])).n,1);
  const projection=await offer(b,l.id,160,200,randomUUID(),'bid-preview');
  assert.equal(projection.free,String(await cash(b)-160n));
  assert.equal(projection.forecast.at(-1).balance,String(await cash(b)-170n));
  await offer(b,l.id,160);
  assert.equal(await reserve(b),160n);assert.equal(await reserve(c),0n);
  await offer(a,l.id,161,409);assert.equal(await reserve(a),101n);
  console.log('PASS AU outbid and concurrent bids: 200 -> 100 on remaining lot; 110 -> 115; one equal bid accepted; final 160');
  const buyerCash=await cash(b),sellerCash=await cash(seller);
  const late=await prepared(c,l.id,161);
  const lateCash=await cash(c);
  await dropBidBeforeDelivery(c.id,late.command);
  if(process.env.WAVE1_BROWSER_DRIVER) {
    await checkBrowserRetry(origin,c.token,l.id,'161',{change:()=>jump(Number(l.closes_ms)+20),salePrice:'160'});
  } else await jump(Number(l.closes_ms)+20);
  const closed=await late.submit(409);
  const winnerName=(await one('SELECT name FROM corporations WHERE id=$1',[b.id])).name;
  assert.equal(closed.error.code,'LOT_CLOSED');
  assert.deepEqual(closed.lotResult,{id:l.id,status:'sold',winner:b.id,winnerName,price:'160'});
  assert.deepEqual((await late.submit(409)).lotResult,closed.lotResult);
  assert.equal((await one('SELECT count(*)::int AS n FROM wave1_bids WHERE request_id=$1',[late.input.requestId])).n,0);
  assert.equal(await reserve(c),0n);
  assert.equal(await cash(c),lateCash);
  console.log('PASS undelivered sold: attempted 161 absent before close; identical retry returns winner at 160, zero records and reserve');
  console.log('PASS same lot sold: stale 161 receives winner and final price 160; repeat leaves losing reserve at zero');
  await Promise.all([b.me(),seller.me(),a.me()]);
  const deal=await one('SELECT * FROM wave1_auction_lots WHERE id=$1',[l.id]);
  assert.deepEqual([deal.status,deal.leader,deal.price,deal.debt_status,Number(deal.debt_due)-Number(deal.transferred_ms)],['sold',b.id,'160','pending',H]);
  assert.equal(await reserve(b),0n);assert.equal(await reserve(a),101n);
  assert.equal(await cash(b),buyerCash-160n);assert.equal(await cash(seller),sellerCash+160n);
  assert.deepEqual(await retry(),record.receipt);
  assert.equal(await reserve(b),0n);assert.equal(await cash(b),buyerCash-160n);
  assert.equal((await stored()).length,1);
  console.log('PASS lost receipt after close: original bid 110 confirmed, final price 160 unchanged, reserve zero');
  const pending=await offer(b,other.id,102,200,randomUUID(),'bid-preview');
  assert.deepEqual(pending.forecast.flatMap(p=>p.debts.map(d=>[d.id,d.source,d.status])),[
    [l.id,'won','paid'],[other.id,'proposed','paid']]);
  assert.equal(pending.forecast.find(p=>p.debts.some(d=>d.id===l.id)).at,Number(deal.debt_due));
  assert.equal(await reserve(b),0n);
  await offer(c,l.id,161,409);
  const assets=await db.query(`SELECT n.id,n.corporation_id,n.parent_node_id,m.units,m.running_since,m.accrued
    FROM nodes n JOIN wave1_meter m ON n.id=m.node_id WHERE n.id=ANY($1)`,[l.assets.map(n=>n.id)]);
  const buyerGateway=(await one('SELECT gateway_id FROM wave1_companies WHERE corporation_id=$1',[b.id])).gateway_id;
  assert.equal(assets.rowCount,3);
  assert.ok(assets.rows.every(n=>n.corporation_id===b.id&&n.parent_node_id===buyerGateway&&n.running_since===null&&n.accrued==='0'));
  const inherited=l.assets.find(n=>n.kind==='storage').id;
  assert.equal(assets.rows.find(n=>n.id===inherited).units,7);
  assert.deepEqual(await one('SELECT debt,stored_data,storage_id,gpu_id FROM wave1_companies WHERE corporation_id=$1',[seller.id]),
    {debt:0,stored_data:0,storage_id:null,gpu_id:null});
  assert.equal((await b.me()).storedData,100);
  await jump(Number(deal.debt_due)-1000);await b.me();assert.equal(await cash(b),buyerCash-160n);
  await jump(Number(deal.debt_due)+10);await Promise.all([b.me(),b.me()]);assert.equal(await cash(b),buyerCash-170n);
  assert.equal((await one('SELECT debt_status FROM wave1_auction_lots WHERE id=$1',[l.id])).debt_status,'paid');
  const counts=await db.query("SELECT type,count(*)::int AS n FROM economy_transactions WHERE entity_id=$1 GROUP BY type ORDER BY type",[l.id]);
  assert.deepEqual(counts.rows.map(x=>[x.type,x.n]),[['LOT_DEBT_PAYMENT',1],['LOT_PROCEEDS',1],['LOT_PURCHASE',1]]);
  await action(b,'start',{node:l.assets.find(n=>n.kind==='gpu').id});
  await action(b,'start',{node:inherited});
  assert.ok((await b.me()).recovery.nodes.find(n=>n.id===inherited).on);
  const primary=(await one('SELECT storage_id FROM wave1_companies WHERE corporation_id=$1',[b.id])).storage_id;
  await action(b,'start',{node:primary});
  await action(b,'unload',{node:inherited,amount:7},409);
  assert.equal((await one('SELECT units FROM wave1_meter WHERE node_id=$1',[inherited])).units,7);
  await request('/wave1/support',{requestId:randomUUID()},b.token);
  const movedKey=randomUUID(),beforeMove=(await b.me()).storedData;
  await action(b,'unload',{node:inherited,amount:7,requestId:movedKey});
  await action(b,'unload',{node:inherited,amount:7,requestId:movedKey});
  assert.equal((await b.me()).storedData,beforeMove+7);
  assert.equal((await one('SELECT units FROM wave1_meter WHERE node_id=$1',[inherited])).units,0);
  await action(seller,'kit',{node:l.id});assert.ok((await seller.me()).online);
  await action(seller,'kit',{node:l.id},409);
  await offer(a,other.id,243);await jump(Number(other.closes_ms)+20);await a.me();
  assert.equal(await cash(a),1n);
  await jump(Number(other.closes_ms)+H+20);const insolvent=await a.me();
  assert.equal(insolvent.online,false);assert.equal(insolvent.debt,10);assert.ok(insolvent.auction.caseId);
  assert.equal((await one('SELECT debt_status FROM wave1_auction_lots WHERE id=$1',[other.id])).debt_status,'overdue');
  const capped=(await action(a,'publish',{caseId:insolvent.auction.caseId})).lotId;
  const terms=await one('SELECT min_bid,max_bid FROM wave1_auction_lots WHERE id=$1',[capped]);
  const beforeCap=await prepared(b,capped,terms.min_bid);
  await offer(c,capped,terms.max_bid);
  const ceiling=await beforeCap.submit(409);
  assert.deepEqual([ceiling.error.code,ceiling.market.minimum,ceiling.market.price],['BID_RANGE',null,terms.max_bid]);
  assert.equal(await reserve(b),0n);assert.equal(await reserve(c),BigInt(terms.max_bid));
  console.log('PASS same lot ceiling: price '+terms.max_bid+', no higher bid, no new reserve');
  console.log('PASS AU sale and inherited debt: 3 server IDs, 7 data with full buyer warehouse, 160 to seller, 10 due at +1h once; overdue buyer retains debt');
}

async function checkBrowserRetry(origin,token,lot,amount,undelivered=null) {
  const {createRequire}=await import('node:module');
  const {chromium}=createRequire(import.meta.url)(process.env.WAVE1_BROWSER_DRIVER);
  const browser=await chromium.launch({executablePath:process.env.WAVE1_BROWSER_EXE,headless:true});
  try {
    const page=await browser.newPage();
    page.setDefaultTimeout(10000);
    await page.addInitScript(token=>{localStorage.setItem('hvdToken',token);sessionStorage.setItem('hvdTab','corporation');},token);
    const commands=[];
    await page.route('**/api/v1/wave1/bids',async route=>{
      const command=route.request().postDataJSON();
      if(command.action!=='bid') return route.continue();
      commands.push(command);
      if(commands.length>1) return route.continue();
      if(!undelivered) {
        const committed=await route.fetch();
        assert.equal(committed.status(),200);
      }
      await route.abort('connectionreset');
    });
    await page.goto(origin);
    page.once('dialog',dialog=>dialog.accept(amount));
    await page.locator('[data-action="wave-bid"][data-id="'+lot+'"]').click();
    await page.getByRole('button',{name:'Сделать ставку',exact:true}).click();
    const retry=page.getByRole('button',{name:'Повторить отправку',exact:true});
    await retry.waitFor();
    if(undelivered) await undelivered.change();
    await page.reload();
    if(undelivered) {
      // Handle the native price prompt / final-result alert without auto-accepting a bid.
      const dialogDone=page.waitForEvent('dialog',{timeout:10000}).then(async dialog=>{
        try {
          assert.match(dialog.message(),new RegExp('Ставка '+amount+' кр. не принята'));
          if(undelivered.minimum) {
            assert.equal(dialog.defaultValue(),undelivered.minimum);
            await dialog.accept(undelivered.minimum);
          } else {
            assert.ok(dialog.message().includes('Победитель') && dialog.message().includes(undelivered.salePrice+' кр.'));
            await dialog.accept();
          }
        } catch(error) {await dialog.dismiss().catch(()=>{});throw error;}
      });
      await Promise.all([dialogDone,retry.click()]);
      if(undelivered.minimum) {
        const review=page.getByRole('dialog',{name:'Подтвердить ставку '+undelivered.minimum+' кр.?'});
        await review.getByRole('button',{name:'Отмена'}).click();
      }
      console.log('PASS browser undelivered: reload, identical retry, '+(undelivered.minimum?'new minimum and forecast cancelled':'sale result shown'));
    } else {
      await retry.click();
      await page.locator('#notice').getByText(new RegExp('Ставка '+amount+' кр.*принята')).waitFor();
      console.log('PASS browser reload: response cut after acceptance; same confirmed payload, receipt visible and retry cleared');
    }
    assert.equal(commands.length,2);assert.deepEqual(commands[0],commands[1]);
    await retry.waitFor({state:'detached'});
  } finally {await browser.close();}
}
