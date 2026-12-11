import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import {gameTime} from '../src/wave1.mjs';
import {waveActions} from './wave1-test-actions.mjs';

export async function checkEntryDeadline({db,request,company,invite}) {
  const {one,view,cmd,due}=waveActions(db,request);
  assert.match((await one('SELECT current_database() AS name')).name,/^qa_recovery_[0-9a-f]{12}$/);
  const original=pg.Client.prototype.query;
  const clockRead='SELECT floor(extract(epoch FROM (clock_timestamp()-epoch))*1000)::bigint AS ms FROM wave1_clock';
  let time=await gameTime(db);
  // Use one exact game tick for both HTTP requests, independently of network latency.
  pg.Client.prototype.query=function(sql,...args) {
    if(sql===clockRead) return original.call(this,'SELECT $1::bigint AS ms',[time]);
    return original.call(this,sql,...args);
  };
  try {
    const alpha=await company('Альфа · срок входа'),gamma=await company('Гамма · срок входа');
    const a=await invite(alpha,'entry_deadline','OWNER',true),g=await invite(gamma,'remove_deadline','OWNER',true);
    const {gateway_id:gateway}=await one('SELECT gateway_id FROM wave1_companies WHERE corporation_id=$1',[gamma.id]);
    await db.query("UPDATE nodes SET created_at=(SELECT min(created_at)-interval '1 second' FROM nodes) WHERE id=$1",[gateway]);
    await db.query('UPDATE wave1_companies SET external_data=120 WHERE corporation_id=$1',[alpha.id]);
    await request('/wave1/support',{requestId:randomUUID()},a);
    await cmd(a,'discover');time=await due(alpha);
    await cmd(a,'scan',{gateway});time=await due(alpha);
    for(const order of ['entry-first','settle-first','concurrent']) {
      await cmd(a,'play');
      for(const node of ['A1','D1','G1','EXIT']) await cmd(a,'move',{node});
      const me=await view(a);
      const support=me.training.backdoors.supports[0].id;
      const path='/wave1/gateways/'+gateway+'/segment';
      const expiresAt=(await request(path,null,a)).expiresAt;
      await cmd(a,'install-backdoor',{gateway,support});time=await due(alpha);
      const link=(await view(a)).training.backdoors.links[0].id;
      const send=(data,token,status=200)=>request('/wave1/training',data,token,status);
      const scan=await send({action:'scan-network',gateway,requestId:randomUUID()},g);
      time=scan.due;await request(path,null,g);
      time=expiresAt;await request(path,null,a,404);
      const before=(await view(g)).training.actions;
      const remove={action:'remove-backdoor',gateway,detection:link,requestId:randomUUID()};
      const receipt=await send(remove,g);
      const enter={action:'enter-backdoor',gateway,version:(await view(a)).training.version};
      const settle=()=>request(path,null,g);
      const entry=async()=>assert.equal((await send(enter,a,409)).error.code,'BACKDOOR_UNAVAILABLE');
      time=receipt.due;
      if(order==='entry-first') {await entry();await settle();}
      if(order==='settle-first') {await settle();await entry();}
      if(order==='concurrent') await Promise.all([entry(),settle()]);
      await request(path,null,a,404);
      assert.deepEqual(await send(remove,g),receipt);
      assert.equal((await view(g)).training.actions,before-2);
      const fleet=(await view(a)).training.backdoors;
      assert.equal(fleet.supports[0].used,0);assert.equal(fleet.links.length,0);
      console.log('PASS exact gateway deadline '+order+': entry denied, segment closed, slot free, removal replay unchanged');
    }
  } finally {pg.Client.prototype.query=original;}
}
