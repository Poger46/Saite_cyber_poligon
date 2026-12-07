import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {withdraw} from '../src/storage-lots.mjs';

export async function checkCascade({db,request,company,invite}) {
  const H=3600000;
  const rows=async(sql,args=[])=>(await db.query(sql,args)).rows;
  const one=async(sql,args)=>(await rows(sql,args))[0];
  const clock=async()=>Number((await one("SELECT floor(extract(epoch FROM(clock_timestamp()-epoch))*1000) AS t FROM wave1_clock")).t);
  const jump=ms=>db.query("UPDATE wave1_clock SET epoch=clock_timestamp()-$1::bigint*interval '1 millisecond'",[ms]);
  async function org() {
    const {id}=await company('Cascade '+randomUUID());
    const token=await invite({id},'c'+randomUUID().replaceAll('-','').slice(0,20),'OWNER');
    const me=async()=>(await request('/me',null,token)).wave;
    await me();return {id,token,me};
  }
  const act=(who,action,args)=>request('/wave1/recovery',{requestId:randomUUID(),action,...args},who.token);
  async function bid(who,lot,amount,action='bid') {
    const input={requestId:randomUUID(),lotId:lot,amount:String(amount)};
    const quote=await request('/wave1/bids',{...input,action:'bid-preview'},who.token);
    if(action==='bid-preview') return quote;
    return request('/wave1/bids',{...input,action,forecastToken:quote.forecastToken},who.token);
  }
  const lot=id=>one('SELECT * FROM wave1_auction_lots WHERE id=$1',[id]);
  const cash=async who=>Number((await one('SELECT credits FROM corporations WHERE id=$1',[who.id])).credits);
  const snapshot=async(ids)=>rows('SELECT id,debt_status,price,assumed_debt,debt_due,transferred_ms FROM wave1_auction_lots WHERE id=ANY($1) ORDER BY debt_due,id',[ids]);
  const journal=async(ids)=>rows(`SELECT type,count(*)::int AS n,sum(amount)::int AS total FROM economy_transactions
    WHERE entity_id=ANY($1) AND type LIKE 'LOT_%' GROUP BY type ORDER BY type`,[ids]);
  async function assertOwner(assets,owner) {
    const records=await rows(`SELECT n.id,n.corporation_id,m.corporation_id AS meter_owner,m.units,w.storage_id,w.stored_data
      FROM nodes n JOIN wave1_meter m ON m.node_id=n.id JOIN wave1_companies w ON w.corporation_id=m.corporation_id WHERE n.id=ANY($1)`,[assets.map(n=>n.id)]);
    assert.equal(records.length,assets.length);
    assert.ok(records.every(n=>n.corporation_id===owner.id&&n.meter_owner===owner.id));
    for(const n of records) assert.equal(n.id===n.storage_id?n.stored_data:n.units,assets.find(a=>a.id===n.id).stored);
  }
  const sellers=[];
  for(let i=0;i<3;i++) sellers.push(await org());
  const first=await org(),next=await org();
  const ids=[];
  for(const [i,s] of sellers.entries()) {
    await request('/wave1/support',{requestId:randomUUID()},s.token);
    const keep=[4,7,9][i],w=await s.me();
    await withdraw(db,s.id,w.storedData-keep);
    await db.query('UPDATE wave1_companies SET stored_data=$2,debt=10,online=false WHERE corporation_id=$1',[s.id,keep]);
    await db.query('UPDATE wave1_meter SET running_since=NULL,accrued=0 WHERE corporation_id=$1',[s.id]);
    ids.push((await act(s,'publish',{caseId:(await s.me()).auction.caseId})).lotId);
  }
  // Controlled inputs: same deadline to the millisecond, no income from monetization.
  // Align the first buyer's existing base invoices half an hour before each whole hour.
  const t=await clock(),close=t+24*H,due=close+H;
  await db.query('UPDATE wave1_auction_lots SET opened_ms=$2,closes_ms=$3 WHERE id=ANY($1)',[ids,t,close]);
  await db.query('UPDATE wave1_companies SET auction_due=$2 WHERE corporation_id=ANY($1)',[sellers.map(s=>s.id),close]);
  await db.query('UPDATE corporations SET credits=563 WHERE id=$1',[first.id]);
  await db.query('UPDATE wave1_meter SET due_ms=$2,running_since=$3,accrued=0 WHERE corporation_id=$1',[first.id,t+H/2,t-H/2]);
  await db.query('UPDATE wave1_companies SET next_storage=$2 WHERE corporation_id=$1',[first.id,t+H]);
  await db.query('UPDATE corporations SET credits=155 WHERE id=$1',[next.id]);
  await db.query('UPDATE wave1_meter SET running_since=NULL,accrued=0 WHERE corporation_id=$1',[next.id]);
  await db.query('UPDATE wave1_companies SET online=false WHERE corporation_id=$1',[next.id]);
  const sellerCash=await Promise.all(sellers.map(cash));
  const ordered=[...ids].sort();
  await bid(first,ordered[2],100);await bid(first,ordered[1],100);
  const projection=await bid(first,ordered[0],100,'bid-preview');
  assert.equal(projection.free,'263');
  assert.equal(projection.forecast.find(p=>p.at===due).balance,'-17');
  const warning=projection.forecast.find(p=>p.at===due);
  assert.deepEqual(warning.debts.map(d=>[d.id,d.amount,d.source,d.availableAfter]),[
    [ordered[0],'10','proposed','3'],[ordered[1],'10','leading','3'],[ordered[2],'10','leading','3']]);
  assert.ok(warning.debts.every(d=>d.seller.startsWith('Cascade ')));
  assert.deepEqual(projection.forecast.filter(p=>p.opensCase).map(p=>p.caseDebt),['20']);
  assert.equal(projection.forecast.find(p=>p.at===projection.now+H).caseDebt,'0');
  assert.equal((await first.me()).reservedCredits,'200');
  await bid(first,ordered[0],100);
  assert.equal((await first.me()).reservedCredits,'300');
  await jump(close+50);
  await Promise.all([first.me(),...sellers.map(s=>s.me())]);
  const wins=await snapshot(ids);
  assert.ok(wins.every(l=>Number(l.transferred_ms)===close&&Number(l.debt_due)===due&&l.debt_status==='pending'));
  assert.equal(await cash(first),23);
  assert.equal((await first.me()).reservedCredits,'0');
  for(const [i,s] of sellers.entries()) assert.equal(await cash(s),sellerCash[i]+100);
  const oldAssets=(await Promise.all(ids.map(lot))).flatMap(l=>l.assets);
  await assertOwner(oldAssets,first);
  await jump(due-10000);
  const before=await first.me();
  assert.equal(before.credits,'13');assert.ok(before.online);
  assert.ok((await snapshot(ids)).every(l=>l.debt_status==='pending'));
  await jump(due+50);
  const [failed,again]=await Promise.all([first.me(),first.me()]);
  assert.deepEqual([failed.credits,failed.debt,failed.online,failed.auction.state],['3',20,false,'awaiting']);
  assert.ok(failed.auction.caseId);assert.equal(failed.auction.caseId,again.auction.caseId);
  assert.equal(failed.recovery.nodes.filter(n=>n.on).length,0);
  assert.deepEqual((await snapshot(ids)).map(l=>l.debt_status),['paid','overdue','overdue']);
  assert.deepEqual(warning.debts.map(d=>[d.id,d.status]),(await snapshot(ids)).map(l=>[l.id,l.debt_status]));
  assert.equal(warning.available,failed.credits);assert.equal(warning.caseDebt,String(failed.debt));
  console.log('PASS bid warning vs settlement: 3 x 10, by lot ID; 1 paid, 2 overdue; cash 3, case 20, net -17');
  const initialJournal=await journal(ids);
  assert.deepEqual(initialJournal.map(x=>[x.type,x.n,x.total]),[
    ['LOT_DEBT_OVERDUE',2,0],['LOT_DEBT_PAYMENT',1,-10],['LOT_PROCEEDS',3,300],['LOT_PURCHASE',3,-300]]);
  console.log('PASS cascade simultaneous: 3 x 100, forecast -17, at transfer 23, at due 13 -> 3; 1 paid, 2 overdue, debt 20, one case');

  const resale=await lot((await act(first,'publish',{caseId:failed.auction.caseId})).lotId);
  assert.deepEqual([resale.debt_at_open,resale.assumed_debt,resale.assets.length],[String(20),String(25),11]);
  assert.equal(resale.assets.reduce((sum,n)=>sum+n.stored,0),120);
  const nextWarning=(await bid(next,resale.id,150,'bid-preview')).forecast.at(-1);
  assert.deepEqual([nextWarning.available,nextWarning.caseDebt,nextWarning.opensCase,nextWarning.debts[0].status],['5','25',true,'overdue']);
  await bid(next,resale.id,150);
  await jump(Number(resale.closes_ms)+50);await Promise.all([first.me(),next.me()]);
  assert.equal(await cash(first),153);assert.equal((await first.me()).debt,0);
  assert.equal(await cash(next),5);await assertOwner(resale.assets,next);
  assert.deepEqual((await snapshot(ids)).map(l=>l.debt_status),['paid','transferred','transferred']);
  let sale=await lot(resale.id);assert.equal(sale.debt_status,'pending');
  await jump(Number(sale.debt_due)+50);
  const [nextFail,nextAgain]=await Promise.all([next.me(),next.me()]);
  assert.deepEqual([nextFail.credits,nextFail.debt,nextFail.auction.state],['5',25,'awaiting']);
  assert.ok(nextFail.auction.caseId&&nextFail.auction.caseId!==failed.auction.caseId);
  assert.equal(nextAgain.auction.caseId,nextFail.auction.caseId);
  console.log('PASS cascade second default: resale 150; 11 nodes, 120 data, old debt 20 + accrued 5; buyer has 5, debt 25');

  // Use one of the original sellers as a solvent final buyer. Its gateway survived the first sale.
  const final=sellers[0],last=await lot((await act(next,'publish',{caseId:nextFail.auction.caseId})).lotId);
  assert.equal(last.assumed_debt,'25');assert.equal(last.assets.length,13);
  assert.equal(last.assets.reduce((sum,n)=>sum+n.stored,0),160);
  const finalCash=await cash(final);
  const finalWarning=(await bid(final,last.id,60,'bid-preview')).forecast.at(-1);
  assert.deepEqual([finalWarning.available,finalWarning.caseDebt,finalWarning.opensCase,finalWarning.debts[0].status],[String(finalCash-85),'0',false,'paid']);
  await bid(final,last.id,60);await jump(Number(last.closes_ms)+50);
  await Promise.all([next.me(),final.me()]);
  assert.equal(await cash(final),finalCash-60);assert.equal(await cash(next),65);
  assert.equal((await next.me()).debt,0);await assertOwner(last.assets,final);
  assert.equal((await lot(resale.id)).debt_status,'transferred');
  sale=await lot(last.id);await jump(Number(sale.debt_due)+50);
  await Promise.all([final.me(),final.me(),next.me()]);
  assert.equal((await lot(last.id)).debt_status,'paid');
  assert.equal(await cash(final),finalCash-85);
  await jump(Number(sale.debt_due)+24*H);
  for(const who of [...sellers,first,next]) {
    const w=await who.me();
    assert.equal(w.debt,0);assert.equal(w.auction.caseId,null);assert.equal(w.reservedCredits,'0');
  }
  assert.equal(await cash(final),finalCash-85);
  const totals=await journal([...ids,resale.id,last.id]);
  assert.deepEqual(totals.map(x=>[x.type,x.n,x.total]),[
    ['LOT_DEBT_OVERDUE',3,0],['LOT_DEBT_PAYMENT',2,-35],['LOT_PROCEEDS',5,510],['LOT_PURCHASE',5,-510]]);
  console.log('PASS cascade stopped: final price 60 + 25 debt once; 13 nodes, 160 data; five companies clear at +24h; bids 510/510, total debts paid 35');
}
