import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {browserRun} from './copy-browser.mjs';
import {waveActions} from './wave1-test-actions.mjs';

export async function checkRaidTransferBoundary({db,request,company,invite,origin,sale}) {
  const {view,one,jump,due,cmd}=waveActions(db,request);
  const alpha=await company('Альфа · Вывоз'),gamma=await company('Гамма · Вывоз');
  const a=await invite(alpha,'boundary_alpha','OWNER',true),g=await invite(gamma,'boundary_gamma','OWNER');
  const {gateway_id:gateway,storage_id:storage}=await one('SELECT gateway_id,storage_id FROM wave1_companies WHERE corporation_id=$1',[gamma.id]);
  await db.query('UPDATE wave1_companies SET born_ms=born_ms-49*3600000::bigint WHERE corporation_id IN ($1,$2)',[alpha.id,gamma.id]);
  await db.query("UPDATE nodes SET created_at=(SELECT min(created_at)-interval '1 second' FROM nodes) WHERE id=$1",[gateway]);
  await cmd(a,'discover');await jump(await due(alpha));
  await cmd(a,'scan',{gateway});await jump(await due(alpha));
  await cmd(a,'play');
  for(const node of ['A1','D1','G1','EXIT']) await cmd(a,'move',{node});
  await cmd(a,'decode',{gateway,storage});await jump(await due(alpha));
  const expires=(await view(a)).training.segment.expiresAt;
  const sell=(body,code=200)=>request('/wave1/sales',body,g,code);
  let buyer,buy,proposal,create,accept;
  if(sale) {
    buyer=await company('Бета · Покупка');
    const b=await invite(buyer,'boundary_beta','OWNER');
    buy=(body,code=200)=>request('/wave1/sales',{...body,companyId:buyer.id},b,code);
    const {price,units}=(await view(g)).sales.nodes.find(n=>n.node===storage);
    create={action:'create',node:storage,companyId:gamma.id,buyerName:buyer.name,price,units};
    proposal=await sell({...create,requestId:randomUUID()});
    const quote=await buy({action:'preview',proposalId:proposal.id});
    assert.equal(quote.units,40);
    accept={action:'accept',proposalId:proposal.id,requestId:randomUUID(),price:quote.price,units:quote.units,debt:quote.debt};
  } else {
    await jump(expires-60000);
  }
  const ship=await cmd(a,'transfer',{gateway,storage,amount:10}),deadline=await due(alpha);
  const repeat=()=>request('/wave1/training',ship,a);
  const pending={ok:true,version:ship.version,status:'pending',requested:10,delivered:0,reserved:10};
  const receipt={...pending,status:sale?'delivered':'cancelled',reserved:0,delivered:sale?10:0};
  const snapshot=async()=>{
    const wave=await view(a);
    const {deliveries}=await one("SELECT count(*)::int AS deliveries FROM wave1_training_events WHERE corporation_id=$1 AND kind='TRANSFER'",[alpha.id]);
    const {corporation_id:owner}=await one('SELECT corporation_id FROM nodes WHERE id=$1',[storage]);
    return {alpha:wave.storedData,gamma:(await view(g)).storedData,reserve:wave.reserved,deliveries,owner};
  };
  const started={alpha:40,gamma:40,reserve:10,deliveries:0,owner:gamma.id};
  assert.deepEqual(await snapshot(),started);
  assert.deepEqual(await repeat(),pending);
  if(sale) {
    assert.ok(deadline<expires);
    assert.equal((await sell({...create,requestId:randomUUID()},409)).error.code,'NODE_BUSY');
    assert.equal((await buy(accept,409)).error.code,'NODE_BUSY');
    assert.deepEqual(await repeat(),pending);
    assert.deepEqual(await snapshot(),started);
  } else {
    assert.ok(deadline>expires);
    await jump(expires);
    assert.deepEqual(await repeat(),receipt);
    assert.deepEqual(await snapshot(),{...started,reserve:0});
  }
  await jump(deadline+1);
  const settled={alpha:sale?50:40,gamma:sale?30:40,reserve:0,deliveries:sale?1:0,owner:gamma.id};
  assert.deepEqual(await snapshot(),settled);
  assert.deepEqual(await repeat(),receipt);
  if(sale) {
    const stale=await buy(accept,409);
    assert.equal(stale.error.code,'SALE_QUOTE_CHANGED');
    const q=stale.preview;
    assert.equal(q.units,30);
    const confirmed={...accept,requestId:randomUUID(),units:q.units,price:q.price,debt:q.debt};
    const sold=await buy(confirmed);
    assert.deepEqual([sold.status,sold.units,sold.buyer],['ACCEPTED',30,buyer.id]);
    assert.deepEqual(await buy(confirmed),sold);
    settled.gamma=0;settled.owner=buyer.id;
  }
  const echo=await browserRun({origin,token:a,scenario:'transfer-receipt',attempt:{gateway,delivered:sale,cancelled:!sale}});
  assert.deepEqual(echo,{command:ship,receipt});
  assert.deepEqual(await Promise.all([repeat(),repeat()]),[receipt,receipt]);
  assert.deepEqual(await snapshot(),settled);
  if(sale) {
    const meter=await one('SELECT corporation_id,units FROM wave1_meter WHERE node_id=$1',[storage]);
    assert.deepEqual(meter,{corporation_id:buyer.id,units:30});
    console.log('PASS transfer sale: creation and acceptance blocked during transfer; reserve 10, pending; Alpha 50, Gamma 30 on delivery; sold 30 to Beta, Gamma 0; replays delivered 10/10, reserve 0, one delivery');
  } else console.log('PASS transfer expiry: session expired before delivery; Alpha 40, Gamma 40; repeat cancelled 0/10, reserve 0 at expiry and after delivery deadline; no delivery');
}
