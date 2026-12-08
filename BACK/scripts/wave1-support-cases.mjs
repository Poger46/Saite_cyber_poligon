import assert from 'node:assert/strict';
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
    assert.deepEqual(quote.preview,{price:750,data:15,workPay:0,freeAfter:String(cash-750),dayCost:336,missing:String(1086-cash)});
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
}
