import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {hour} from '../src/recovery.mjs';
import {depositCorporate} from '../src/storage-lots.mjs';

export async function checkStorageFunding({db,request,company,invite,origin,browserRun}) {
  const org=await company('Funding '+randomUUID()),id=org.id;
  const token=await invite(org,'f'+randomUUID().replaceAll('-','').slice(0,20),'OWNER');
  const me=async()=>(await request('/me',null,token)).wave;
  const one=async(sql,args)=>(await db.query(sql,args)).rows[0];
  const firstView=await me();
  const node=firstView.recovery.nodes.find(n=>n.primary).id;
  const anchor=Number((await one('SELECT due_ms FROM wave1_meter WHERE node_id=$1',[node])).due_ms);
  const jump=ms=>db.query("UPDATE wave1_clock SET epoch=clock_timestamp()-$1::bigint*interval '1 millisecond'",[ms]);
  const funds=(credits,data,previousCredits,previousData)=>({node,requestId:randomUUID(),priceCredits:480,priceData:23,credits,data,previousCredits,previousData});
  const post=(cmd,code=200)=>request('/wave1/storage-upgrade',cmd,token,code);
  const meter=()=>one('SELECT equipment_level,upgrade_project,upgrade_basis::text,due_ms FROM wave1_meter WHERE node_id=$1',[node]);
  const charges=()=>one("SELECT count(*)::int AS n, sum(amount)::text AS total FROM economy_transactions WHERE entity_id=$1 AND type='STORAGE_CONTRIBUTION'",[node]);
  const bills=async()=>(await db.query("SELECT amount::text FROM economy_transactions WHERE entity_id=$1 AND type='NODE_UPKEEP' ORDER BY idempotency_key",[node])).rows.map(r=>Number(r.amount));
  await depositCorporate(db,id,100-firstView.storedData,0,'QA_OPENING');
  await db.query('UPDATE wave1_companies SET stored_data=100 WHERE corporation_id=$1',[id]);
  const part=funds(200,10,0,0);
  assert.equal((await post({...part,priceCredits:479},409)).error.code,'FUNDING_CHANGED');
  const [a,b]=await Promise.all([post(part),post(part)]);
  assert.deepEqual(a,b);assert.equal(a.level,1);
  assert.equal((await post({...part,data:11},409)).error.code,'REPLAY_CONFLICT');
  assert.equal((await post(funds(200,10,0,0),409)).error.code,'FUNDING_CHANGED');
  assert.equal((await post(funds(281,0,200,10),409)).error.code,'EXCESS_FUNDING');
  let wave=await me();
  assert.deepEqual([wave.storedData,wave.credits,wave.recovery.storageUpgrade.current.capacity],[90,String(BigInt(firstView.credits)-200n),100]);
  assert.deepEqual(await charges(),{n:1,total:'-200'});
  const extra=randomUUID();
  await db.query(`INSERT INTO nodes(id,corporation_id,owner_type,name,server_type,difficulty,parent_node_id,visibility)
    SELECT $2,$1,'PLAYER','QA storage','INFORMATION',1,gateway_id,'BEHIND_GATEWAY' FROM wave1_companies WHERE corporation_id=$1`,[id,extra]);
  await db.query("INSERT INTO wave1_meter(node_id,corporation_id,kind,due_ms) VALUES($1,$2,'storage',$3)",[extra,id,anchor]);
  wave=await me();
  assert.equal(wave.recovery.storageUpgrade.credits,480);
  assert.equal(wave.recovery.nodes.find(n=>n.id===extra).upgrade.credits,640);
  if(browserRun) {
    assert.deepEqual(await browserRun({scenario:'storage-funding',origin,token}),{paid:true});
    console.log('PASS storage funding browser: progress 200/10, submitted credits only, remaining 0/13');
  } else await post(funds(280,0,200,10));
  assert.equal((await meter()).upgrade_basis,'0');
  await jump(anchor+100);
  wave=await me();
  assert.equal(wave.storedData,95);
  assert.deepEqual(await bills(),[-4]);
  assert.deepEqual(wave.recovery.storageUpgrade.current,{level:1,capacity:100,production:5,upkeep:4});
  assert.deepEqual(await charges(),{n:2,total:'-480'});
  console.log('PASS storage funding partial: concurrent replay charged 200/10 once; fleet change preserved 480/23; fully paid credits alone kept L1, capacity 100 and tariff 4');
  await jump(anchor+Math.floor(hour*0.4));
  const last=funds(0,13,480,10);
  const [x,y]=await Promise.all([post(last),post(last)]);
  assert.deepEqual(x,y);assert.equal(x.complete,true);
  assert.deepEqual(await post(part),a);
  assert.deepEqual(await post(last),x);
  wave=await me();
  assert.deepEqual([wave.storedData,wave.recovery.storageUpgrade.current.capacity,wave.recovery.storageUpgrade.current.upkeep],[82,200,8]);
  const finalMeter=await meter();
  assert.deepEqual([finalMeter.equipment_level,finalMeter.upgrade_basis,finalMeter.upgrade_project,Number(finalMeter.due_ms)],[2,'480',null,anchor+hour]);
  assert.deepEqual(await charges(),{n:3,total:'-480'});
  await jump(anchor+hour+100);await me();
  assert.ok((await bills()).includes(-6)); // 0.4h at 4 and 0.6h at 8, fractional carry retained.
  await jump(anchor+2*hour+100);await me();
  assert.deepEqual((await bills()).sort((a,b)=>a-b),[-8,-6,-4]);
  await jump(anchor+30*hour+100);wave=await me();assert.equal(wave.storedData,200);
  console.log('PASS storage funding complete: final 13 data and completed basis 480 once, original billing anchor, invoices 4/6/8 and real stock reached 200');
  await checkNextLevels({db,request,company,invite,origin,browserRun});
}

async function checkNextLevels({db,request,company,invite,origin,browserRun}) {
  const org=await company('Storage levels '+randomUUID());
  const token=await invite(org,'s'+randomUUID().replaceAll('-','').slice(0,20),'OWNER');
  const view=async()=>(await request('/me',null,token)).wave;
  const post=cmd=>request('/wave1/storage-upgrade',cmd,token);
  const start=await view();
  const node=start.recovery.nodes.find(n=>n.primary).id;
  function installment(q,credits,data) {
    return {node,requestId:randomUUID(),priceCredits:q.credits,priceData:q.data,
      previousCredits:q.paidCredits??0,previousData:q.paidData??0,credits,data};
  }
  const installL2=installment(start.recovery.storageUpgrade,480,23);
  assert.equal((await post(installL2)).level,2);
  // Produce the funding stock in the normal accumulate mode on the disposable game clock.
  const {rows:[clock]}=await db.query('SELECT next_storage FROM wave1_companies WHERE corporation_id=$1',[org.id]);
  await db.query("UPDATE wave1_clock SET epoch=clock_timestamp()-$1::bigint*interval '1 millisecond'",[Number(clock.next_storage)+10*hour+1000]);
  const before=await view();
  const quote=before.recovery.storageUpgrade;
  assert.deepEqual([quote.credits,quote.data,quote.current.level,quote.next.level,before.storedData],[1494,71,2,3,72]);
  const first=installment(quote,600,30);
  const [a,b]=await Promise.all([post(first),post(first)]);
  assert.deepEqual(a,b);
  assert.deepEqual([a.complete,a.level,a.paidCredits,a.paidData],[false,2,600,30]);
  const partial=await view();
  const progress=partial.recovery.storageUpgrade;
  assert.deepEqual([progress.current.capacity,progress.current.upkeep,progress.current.production,progress.paidCredits,progress.paidData],[200,8,5,600,30]);
  assert.equal(BigInt(partial.credits),BigInt(before.credits)-600n);
  assert.deepEqual([partial.storedData,partial.training.actions],[42,before.training.actions]);
  let last=installment(progress,894,41);
  if(browserRun) {
    const saved=await browserRun({scenario:'storage-finish-l3',origin,token,node});
    last=saved.command;
    assert.deepEqual([last.credits,last.data],[894,41]);
    console.log('PASS storage L3 browser: paid 894/41 after 600/30, confirmed L3 and displayed L4 funding control');
  }
  const [x,y]=await Promise.all([post(last),post(last)]);
  assert.deepEqual(x,y);
  assert.deepEqual([x.complete,x.level,x.paidCredits,x.paidData],[true,3,1494,71]);
  assert.deepEqual(await post(first),a);
  const done=await view();
  assert.equal(BigInt(done.credits),BigInt(before.credits)-1494n);
  assert.deepEqual([done.storedData,done.training.actions],[1,before.training.actions-1]);
  const next=done.recovery.storageUpgrade;
  assert.deepEqual(next.current,{level:3,capacity:300,production:5,upkeep:12});
  assert.deepEqual([next.next.level,next.credits,next.data],[4,2993,141]);
  const {rows:[meter]}=await db.query('SELECT n.name,m.upgrade_project,m.upgrade_basis::text FROM wave1_meter m JOIN nodes n ON n.id=m.node_id WHERE n.id=$1',[node]);
  assert.deepEqual(meter,{name:'Хранилище L3',upgrade_project:null,upgrade_basis:'1974'});
  const {rows:[payments]}=await db.query("SELECT count(*)::int AS n,sum(amount)::int AS total FROM economy_transactions WHERE entity_id=$1 AND type='STORAGE_CONTRIBUTION'",[node]);
  assert.deepEqual(payments,{n:3,total:-1974});
  const l4=await post(installment(next,1,1));
  assert.deepEqual([l4.complete,l4.level,l4.paidCredits,l4.paidData],[false,3,1,1]);
  const after=await view();
  assert.equal(BigInt(after.credits),BigInt(done.credits)-1n);
  assert.deepEqual([after.storedData,after.recovery.storageUpgrade.paidCredits,after.recovery.storageUpgrade.paidData],[0,1,1]);
  console.log('PASS storage L3 installments: 1494/71 once, 200 -> 300, upkeep 8 -> 12, production 5, L4 quote 2993/141 and accepted 1/1');
}
