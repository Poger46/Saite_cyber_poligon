import assert from 'node:assert/strict';
import {hour} from '../src/recovery.mjs';
import {depositCorporate} from '../src/storage-lots.mjs';
import {waveActions} from './wave1-test-actions.mjs';
import {randomUUID} from 'node:crypto';

export async function checkSupportPurchase({db,request,company,invite,origin,browserRun}) {
  for(const cash of [1085,1086]) {
    const org=await company('Support '+randomUUID());
    const token=await invite(org,'p'+randomUUID().replaceAll('-','').slice(0,20),'OWNER');
    const buy=payload=>request('/wave1/support',payload,token);
    await buy({requestId:randomUUID()}); // First support at the initial tariff.
    await db.query('UPDATE corporations SET credits=$2 WHERE id=$1',[org.id,cash]);
    const snapshot=async()=>(await db.query(`SELECT c.credits,w.stored_data,
      (SELECT count(*)::int FROM wave1_support WHERE corporation_id=c.id) AS supports,
      (SELECT count(*)::int FROM economy_transactions WHERE corporation_id=c.id AND type='SERVER_PURCHASE') AS charges,
      (SELECT actions FROM wave1_characters ch JOIN corporation_memberships cm USING(player_id) WHERE cm.corporation_id=c.id) AS actions
      FROM corporations c JOIN wave1_companies w ON c.id=w.corporation_id WHERE c.id=$1`,[org.id])).rows[0];
    const before=await snapshot(),requestId=randomUUID();
    const quote=await buy({action:'preview',requestId});
    const {budget,...purchase}=quote.preview;
    assert.equal(budget.observedLoss,0);
    assert.deepEqual(purchase,{price:750,data:15,workPay:0,freeAfter:String(cash-750),dayCost:336,missing:String(1086-cash)});
    const warning=cash===1085;
    if(browserRun) {
      const {message}=await browserRun({scenario:'support',origin,token});
      assert.match(message,/750 кр. и 15 данных/);
      assert.ok(message.includes('свободной казне: '+(cash-750)+' кр.'));
      assert.match(message,/24 игровых часа: 336 кр/);
      assert.equal(message.includes('На содержание не хватит'),warning);
      if(warning) assert.ok(message.includes('не хватит 1 кр.'));
    }
    assert.deepEqual(await snapshot(),before);
    // If funds change between preview and confirmation, require the revised quote.
    await db.query('UPDATE corporations SET credits=credits+1 WHERE id=$1',[org.id]);
    const stale=await buy({action:'confirm',quote:quote.quote,requestId});
    assert.equal(stale.preview.freeAfter,String(cash-749));
    await db.query('UPDATE corporations SET credits=credits-1 WHERE id=$1',[org.id]);
    const confirm={requestId,action:'confirm',quote:quote.quote};
    const [a,b]=await Promise.all([buy(confirm),buy(confirm)]);
    assert.equal(a.node_id,b.node_id);
    assert.deepEqual([a.created,b.created].sort(),[false,true]);
    assert.deepEqual(await buy(confirm),{node_id:a.node_id,created:false});
    assert.deepEqual(await snapshot(),{credits:String(cash-750),stored_data:before.stored_data-15,
      supports:before.supports+1,charges:before.charges+1,actions:before.actions-1});
    console.log(`PASS support ${cash}: free ${cash-750}, upkeep 336, shortage ${1086-cash}; preview and cancel free, concurrent confirmation one node, 750 credits, 15 data and one action`);
    if(browserRun) console.log('PASS support dialog '+cash+': price, remaining treasury, day cost and warning verified in browser');
  }
  const other=await company('Budget rival '+randomUUID());
  const runner=await invite(other,'r'+randomUUID().replaceAll('-','').slice(0,20),'OWNER',true);
  await request('/wave1/storage-mode',{mode:'monetize'},runner);
  await db.query('UPDATE wave1_companies SET born_ms=born_ms-$2 WHERE corporation_id=$1',[other.id,8*24*hour]);
  for(const loss of [20,40]) await verifyBudget({db,request,company,invite,origin,browserRun,other,runner},loss);
}

async function verifyBudget({db,request,company,invite,origin,browserRun,other,runner},loss) {
  const org=await company('Budget '+randomUUID());
  const username=()=>'b'+randomUUID().replaceAll('-','').slice(0,20);
  const owner=await invite(org,username(),'OWNER');
  const {me,view,one,jump,due,access,deliver}=waveActions(db,request);
  const buyer=(await me(owner)).player.id,attacker=(await me(runner)).player.id;
  const buy=payload=>request('/wave1/support',payload,owner);
  await request('/wave1/storage-mode',{mode:'monetize'},owner);
  // Only the opening inventory, character funds, ages and prior day's sample are fixtures.
  await db.query('UPDATE wave1_companies SET born_ms=born_ms-$2 WHERE corporation_id=$1',[org.id,8*24*hour]);
  await db.query('UPDATE players SET personal_credits=500 WHERE id=$1',[buyer]);
  await depositCorporate(db,org.id,60,0,'QA_OPENING');
  await db.query('UPDATE wave1_companies SET stored_data=100 WHERE corporation_id=$1',[org.id]);
  const warehouse=await one('SELECT next_storage,gateway_id FROM wave1_companies WHERE corporation_id=$1',[org.id]);
  const times=[10,13,16,19].map(min=>Number(warehouse.next_storage)+min*60000);
  for(const time of times) await db.query(`INSERT INTO wave1_training_events
    (corporation_id,player_id,source_id,kind,game_ms,amount,personal) VALUES($1,$2,$3,'TRANSFER',$4,$5,0)`,
    [other.id,attacker,org.id,time-24*hour,loss/4]);
  const requestId=randomUUID(),memory=randomUUID();
  const first=await buy({action:'preview',requestId});
  await request('/wave1/training',{action:'request-memory',requestId:memory},owner);
  const revised=await buy({action:'confirm',requestId,quote:first.quote});
  assert.notEqual(revised.quote,first.quote);
  const expected=loss===20?2252:2072;
  const b=revised.preview.budget;
  assert.deepEqual(b,{freeAtEnd:String(expected),revenue:loss===20?540:360,paidUpkeep:288,paidDebts:'0',
    unpaid:'0',requested:10,used:10,observedLoss:loss,stolen:loss});
  if(browserRun) {
    const {message}=await browserRun({scenario:'support',origin,token:owner});
    const compact=message.replace(/\s/g,'');
    assert.ok(compact.includes('через24игровыхчаса—'+expected+'кр.'));
    assert.ok(compact.includes('уйдёт10из10данных'));
    assert.ok(compact.includes('прогнозпотерь—'+loss+'.'));
  }
  const created=await buy({action:'confirm',requestId,quote:revised.quote});
  assert.equal(created.created,true);
  const end=Number((await one('SELECT next_bill FROM wave1_support WHERE node_id=$1',[created.node_id])).next_bill)+23*hour;
  await request('/wave1/training',{action:'approve-memory',requestId:memory},owner);
  assert.equal(Number((await me(owner)).player.personalCredits),200);
  await jump(Number(warehouse.next_storage));
  // This scenario starts with a previously discovered target.
  await db.query('INSERT INTO node_discoveries(corporation_id,node_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[other.id,warehouse.gateway_id]);
  await request('/incidents',{targetNodeId:warehouse.gateway_id,version:(await view(runner)).training.version},runner);
  await jump(await due(other));
  await access(other,runner);
  for(const time of times) {
    await jump(time+1000);
    await deliver(other,runner,loss/4);
  }
  await jump(end+100);
  const result=await view(owner);
  assert.deepEqual([result.credits,result.storedData,result.online],[String(expected),0,true]);
  const ledger=await one(`SELECT sum(amount) FILTER(WHERE type='STORAGE_INCOME')::int AS revenue,
    -sum(amount) FILTER(WHERE type='NODE_UPKEEP')::int AS upkeep FROM economy_transactions WHERE corporation_id=$1`,[org.id]);
  assert.deepEqual(ledger,{revenue:b.revenue,upkeep:b.paidUpkeep});
  const taken=await one("SELECT sum(amount)::int AS units FROM wave1_training_events WHERE source_id=$1 AND game_ms>=$2 AND kind='TRANSFER'",[org.id,Number(warehouse.next_storage)]);
  assert.equal(taken.units,b.stolen);
  console.log(`PASS purchase budget ${loss}: observed and delivered ${taken.units}, requests 10, income ${ledger.revenue}, upkeep ${ledger.upkeep}, preview and actual free ${result.credits}`);
}
