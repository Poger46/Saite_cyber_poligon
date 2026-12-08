import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';

export async function checkFundedLot({db,request,company,invite,origin,browserRun}) {
  const one=async(sql,args)=>(await db.query(sql,args)).rows[0];
  const jump=ms=>db.query("UPDATE wave1_clock SET epoch=clock_timestamp()-$1::bigint*interval '1 millisecond'",[ms]);
  async function participant() {
    const org=await company('Funded lot '+randomUUID());
    const token=await invite(org,'p'+randomUUID().replaceAll('-','').slice(0,20),'OWNER');
    return {id:org.id,token,view:async()=>(await request('/me',null,token)).wave};
  }
  const meter=node=>one('SELECT corporation_id,equipment_level,upgrade_project,upgrade_basis::text FROM wave1_meter WHERE node_id=$1',[node]);
  const fund=(who,cmd,status=200)=>request('/wave1/storage-upgrade',cmd,who.token,status);
  const project={credits:480,data:23,paidCredits:200,paidData:10};
  const remainder=node=>({node,requestId:randomUUID(),priceCredits:480,priceData:23,previousCredits:200,previousData:10,credits:280,data:13});
  async function publish(who) {
    await request('/wave1/support',{requestId:randomUUID()},who.token); // Paid equipment gives the lot its sale basis.
    const node=(await who.view()).recovery.nodes.find(n=>n.primary).id;
    const first={...remainder(node),previousCredits:0,previousData:0,credits:200,data:10};
    const receipt=await fund(who,first);
    // On the isolated copy, exhaust the treasury and let the normal invoices open the case.
    await db.query('UPDATE corporations SET credits=0 WHERE id=$1',[who.id]);
    const {due}=await one('SELECT max(due_ms) AS due FROM wave1_meter WHERE corporation_id=$1',[who.id]);
    await jump(Number(due)+100);
    const disabled=await who.view();
    assert.ok(disabled.debt>0&&!disabled.online);
    const command={action:'publish',caseId:disabled.auction.caseId,requestId:randomUUID()};
    const {lotId}=await request('/wave1/recovery',command,who.token);
    const opened=(await who.view()).auction.lots.find(l=>l.id===lotId);
    assert.ok(opened);
    const asset=opened.assets.find(n=>n.id===node);
    assert.deepEqual(asset.project,project);assert.equal(asset.level,1);
    assert.deepEqual([opened.invested,asset.invested],['500','0']);
    return {node,lot:opened,first,receipt};
  }

  const seller=await participant(),buyer=await participant();
  const {node,lot,first,receipt}=await publish(seller);
  const before=await seller.view();
  assert.equal((await fund(seller,remainder(node),409)).error.code,'ASSETS_LOCKED');
  assert.deepEqual(await fund(seller,first),receipt);
  const after=await seller.view();
  assert.deepEqual([after.credits,after.storedData],[before.credits,before.storedData]);
  assert.deepEqual((await meter(node)).upgrade_project,project);
  if(browserRun) await browserRun({scenario:'funded-lot-open',origin,token:seller.token,node,lot:lot.id});
  console.log('PASS funded lot locked: 200/10 preserved, new payment rejected, receipt replay free, unpaid upgrade excluded from lot basis 500');

  const bid={requestId:randomUUID(),lotId:lot.id,amount:'100'};
  const preview=await request('/wave1/bids',{...bid,action:'bid-preview'},buyer.token);
  const accepted=await request('/wave1/bids',{...bid,action:'bid',forecastToken:preview.forecastToken},buyer.token);
  assert.equal(accepted.accepted,true);
  await jump(Number(lot.closes_ms)+100);
  const won=await buyer.view();
  const acquired=won.recovery.nodes.find(n=>n.id===node);
  assert.ok(acquired&&!acquired.primary&&!acquired.on);
  assert.deepEqual([acquired.upgrade.credits,acquired.upgrade.data,acquired.upgrade.paidCredits,acquired.upgrade.paidData],[480,23,200,10]);
  assert.deepEqual([won.recovery.storageUpgrade.credits,won.recovery.storageUpgrade.data],[640,30]);
  assert.deepEqual(await meter(node),{corporation_id:buyer.id,equipment_level:1,upgrade_project:project,upgrade_basis:'0'});
  const deal=await one('SELECT status,leader,price::text FROM wave1_auction_lots WHERE id=$1',[lot.id]);
  assert.deepEqual(deal,{status:'sold',leader:buyer.id,price:'100'});
  assert.equal((await fund(seller,remainder(node),409)).error.code,'LEVEL_CHANGED');
  const sold=await seller.view();
  assert.ok(!sold.recovery.nodes.some(n=>n.id===node));
  assert.equal(sold.credits,String(BigInt(after.credits)+100n));
  console.log('PASS funded lot handover: buyer received identical node, fixed price 480/23 despite new fleet price 640/30, seller lost spending rights');

  let command=remainder(node),result;
  if(browserRun) {
    ({command,result}=await browserRun({scenario:'funded-lot-complete',origin,token:buyer.token,node}));
    console.log('PASS funded lot browser: frozen seller card, public lot progress and winner confirmation for 280/13');
  } else result=await fund(buyer,command);
  assert.equal(result.complete,true);assert.equal(result.node,node);
  assert.deepEqual(await fund(buyer,command),result);
  const done=await buyer.view();
  const final=done.recovery.nodes.find(n=>n.id===node);
  assert.deepEqual(final.upgrade.current,{level:2,capacity:200,production:5,upkeep:8});
  assert.equal(done.credits,String(BigInt(won.credits)-280n));assert.equal(done.storedData,won.storedData-13);
  assert.deepEqual(await meter(node),{corporation_id:buyer.id,equipment_level:2,upgrade_project:null,upgrade_basis:'480'});
  for(const [who,expected] of [[seller,'-200'],[buyer,'-280']]) {
    const entries=await one("SELECT count(*)::int AS n,sum(amount)::text AS total FROM economy_transactions WHERE corporation_id=$1 AND entity_id=$2 AND type='STORAGE_CONTRIBUTION'",[who.id,node]);
    assert.deepEqual(entries,{n:1,total:expected});
  }
  console.log('PASS funded lot completion: winner paid only 280/13 once, L2 capacity 200 and upkeep 8; completed investment 480 once');

  const other=await participant(),unsold=await publish(other);
  await jump(Number(unsold.lot.closes_ms)+100);
  await other.view();
  assert.equal((await one('SELECT status FROM wave1_auction_lots WHERE id=$1',[unsold.lot.id])).status,'unsold');
  assert.deepEqual(await meter(unsold.node),{corporation_id:other.id,equipment_level:1,upgrade_project:project,upgrade_basis:'0'});
  console.log('PASS funded lot unsold: original owner retained L1 and the full 200/10 progress');
}
