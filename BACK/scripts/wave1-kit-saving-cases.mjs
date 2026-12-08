import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';

const hour=3600000;
export async function kitAuctionFixture({db,request,company,invite}) {
  const one=async(sql,args)=>(await db.query(sql,args)).rows[0];
  const jump=ms=>db.query("UPDATE wave1_clock SET epoch=clock_timestamp()-$1::bigint*interval '1 millisecond'",[ms]);
  const act=(token,action,fields={},status=200)=>request('/wave1/recovery',{action,requestId:randomUUID(),...fields},token,status);
  async function participant() {
    const org=await company('Kit QA '+randomUUID());
    return {...org,token:await invite(org,'k'+randomUUID().replaceAll('-','').slice(0,20),'OWNER')};
  }
  const buyer=await participant();
  async function sellAll(seller) {
    await request('/wave1/support',{requestId:randomUUID()},seller.token);
    await db.query('UPDATE wave1_companies SET debt=10,online=false WHERE corporation_id=$1',[seller.id]);
    await db.query('UPDATE wave1_meter SET running_since=NULL,accrued=0 WHERE corporation_id=$1',[seller.id]);
    const before=(await request('/me',null,seller.token)).wave;
    const {lotId}=await act(seller.token,'publish',{caseId:before.auction.caseId});
    const bid={lotId,requestId:randomUUID(),amount:'100'};
    const preview=await request('/wave1/bids',{...bid,action:'bid-preview'},buyer.token);
    assert.ok((await request('/wave1/bids',{...bid,action:'bid',forecastToken:preview.forecastToken},buyer.token)).accepted);
    await jump(Number((await one('SELECT closes_ms FROM wave1_auction_lots WHERE id=$1',[lotId])).closes_ms)+100);
    assert.equal((await request('/me',null,seller.token)).wave.auction.kit,lotId);
    return lotId;
  }
  return {one,jump,act,participant,sellAll};
}

export async function checkKitSaving({db,request,company,invite,browserRun,origin}) {
  const {one,jump,act,participant,sellAll}=await kitAuctionFixture({db,request,company,invite});
  for(const [target,early] of [[1800,false],[1920,false],[1920,true]]) {
    const seller=await participant();
    const lot=await sellAll(seller);
    const deputy=target===1800?await invite(seller,'d'+randomUUID().replaceAll('-','').slice(0,20),'MEMBER'):null;
    if(deputy) await db.query("UPDATE corporation_memberships SET role='DEPUTY' WHERE corporation_id=$1 AND role='MEMBER'",[seller.id]);
    const goal={node:lot,amount:target,requestId:randomUUID()};
    const reserved=20;
    await db.query('UPDATE corporations SET credits=$2 WHERE id=$1',[seller.id,target-13+reserved]);
    await db.query('UPDATE wave1_companies SET external_data=3,reserved_credits=$2 WHERE corporation_id=$1',[seller.id,reserved]);
    const log=async()=>one(`SELECT c.credits,w.external_data,l.kit_saving,l.kit_reached_ms,l.kit_used,w.next_bill,
      (SELECT count(*)::int FROM wave1_meter WHERE corporation_id=c.id) AS nodes,
      (SELECT count(*)::int FROM economy_transactions WHERE corporation_id=c.id AND type='GATEWAY_SALE') AS sales
      FROM corporations c JOIN wave1_companies w ON w.corporation_id=c.id JOIN wave1_auction_lots l ON l.id=$2 WHERE c.id=$1`,[seller.id,lot]);
    if(deputy) {
      assert.equal((await act(deputy,'kit-save',goal,403)).error.code,'OWNER_REQUIRED');
      assert.equal((await act(deputy,'kit',{node:lot},403)).error.code,'OWNER_REQUIRED');
    }
    const before=await log();
    const enable=await act(seller.token,'kit-save',goal);
    assert.deepEqual(await act(seller.token,'kit-save',goal),enable);
    const active=await log();
    assert.deepEqual([Number(active.credits)-reserved,active.external_data,active.kit_saving],[target-10,0,true]);
    if(!early) {
      // Supply spare stock on the restored copy. Only the scheduler may act from here until both ticks finish.
      await db.query('UPDATE wave1_companies SET external_data=20 WHERE corporation_id=$1',[seller.id]);
      for(const tick of [1,2]) {
        const deadline=Number(active.next_bill)+(tick-1)*hour;
        await jump(deadline+100);
        let snap=await log();
        const until=Date.now()+30000;
        while(Number(snap.next_bill)<=deadline && Date.now()<until) {await delay(200);snap=await log();}
        assert.ok(Number(snap.next_bill)>deadline,'background gateway tick timed out');
        assert.deepEqual([Number(snap.credits)-reserved,snap.external_data,snap.kit_saving,snap.nodes,snap.sales-before.sales],
          [target,tick===1?20:30,false,0,2]);
        assert.equal(Number(snap.kit_reached_ms),Number(active.next_bill));
      }
      const result=(await request('/me',null,seller.token)).wave;
      assert.deepEqual(result.auction.kitSaving,{target:String(target),active:false,reachedAt:active.next_bill});
      if(browserRun) {
        const ui=await browserRun({origin,token:seller.token,scenario:'kit-notice',amount:target});
        assert.ok(ui.notice && ui.cancelled);
        assert.equal((await log()).nodes,0);
      }
    }
    const buy={node:lot,requestId:randomUUID()};
    const [first,again]=await Promise.all([act(seller.token,'kit',buy),act(seller.token,'kit',buy)]);
    assert.deepEqual(again,first);
    await act(seller.token,'kit',{node:lot},409);
    const end=await log();
    assert.deepEqual([end.nodes,end.kit_used,end.kit_saving,Number(end.credits)-reserved],[2,true,false,target-1800-(early?10:0)]);
    assert.equal((await request('/me',null,seller.token)).wave.storedData,0);
    console.log('PASS kit saving '+(early?'early':target)+': free='+String(Number(end.credits)-reserved)+' after owner purchase, paid nodes=2, reserved=20'+(early?' before reaching 1920':' after offline completion, one persistent notice, excess stock retained'));
  }
}
