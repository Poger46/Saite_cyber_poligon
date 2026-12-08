import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {depositCorporate} from '../src/storage-lots.mjs';
import {hour} from '../src/recovery.mjs';

export async function checkStorageForecast({db,request,company,invite,origin,browserRun}) {
  const one=async(sql,args)=>(await db.query(sql,args)).rows[0];
  const jump=ms=>db.query("UPDATE wave1_clock SET epoch=clock_timestamp()-$1::bigint*interval '1 millisecond'",[ms]);
  for(const name of ['full','reserved','disconnect']) {
    const org=await company('Storage '+randomUUID());
    const token=await invite(org,'w'+randomUUID().replaceAll('-','').slice(0,20),'OWNER',true);
    const me=()=>request('/me',null,token);
    const member=(await me()).corporation.membershipId, id=org.id;
    const at=Number((await one('SELECT floor(extract(epoch FROM(clock_timestamp()-epoch))*1000) AS ms FROM wave1_clock')).ms);
    const cash=name==='disconnect'?19:1000,held=name==='reserved'?5:0;
    await db.query('UPDATE corporations SET credits=$2 WHERE id=$1',[id,cash]);
    await db.query("UPDATE wave1_companies SET stored_data=85,next_storage=$2,next_bill=$2,mode='accumulate' WHERE corporation_id=$1",[id,at+hour]);
    await depositCorporate(db,id,45,at,'QA_OPENING');
    await db.query('UPDATE wave1_meter SET due_ms=$2,running_since=$3,accrued=0 WHERE corporation_id=$1',[id,at+hour,at]);
    if(held) {
      const raid={phase:'transferring',reserved:held,requested:held,due:at+4*hour,accessUntil:at+5*hour,version:1,member,owner:member};
      await db.query('INSERT INTO wave1_training VALUES($1,$2) ON CONFLICT(corporation_id) DO UPDATE SET state=excluded.state',[id,raid]);
    }
    let wave=(await me()).wave;
    const forecast=wave.recovery.storageForecast;
    assert.equal(forecast.fullAt,name==='disconnect'?null:at+(held?2:3)*hour);
    assert.equal(forecast.disconnectAt,name==='disconnect'?at+2*hour:null);
    if(browserRun) {
      const {message}=await browserRun({origin,token,scenario:'storage-forecast'});
      assert.ok(message.includes(name==='disconnect'?'Отключение через 2 ч из-за неоплаты содержания':
        'Свободные места закончатся через '+(held?2:3)+' ч'),message);
    }
    for(let n=1;n<=(name==='full'?3:2);n++) {
      await jump(at+n*hour+100);
      wave=(await me()).wave;
      assert.equal(wave.storedData,85+n*5);
      assert.equal(wave.reserved,held);
      assert.equal(wave.online,name!=='disconnect'||n===1);
      const current=wave.recovery.storageForecast;
      if(name==='disconnect') {
        assert.equal(wave.credits,n===1?'9':'3');
        assert.equal(wave.debt,n===1?0:4);
        if(n===2) assert.equal(current.offline,'debt');
      } else {
        assert.equal(current.fullAt,wave.storedData+held===100?current.now:forecast.fullAt);
      }
    }
    if(name==='reserved') {
      await jump(at+4*hour+100);
      wave=(await me()).wave;
      assert.deepEqual([wave.storedData,wave.reserved],[100,0]);
    }
    if(name==='full') {
      const key=randomUUID(), player=(await me()).player.id;
      await db.query('UPDATE players SET personal_credits=300 WHERE id=$1',[player]);
      const command=action=>request('/wave1/training',{action,requestId:key},token);
      await command('request-memory');
      let view=(await me()).wave;
      assert.equal(view.storedData,100);
      await command('approve-memory');
      view=(await me()).wave;
      assert.equal(view.storedData,90);
      assert.equal(view.recovery.storageForecast.fullAt,at+5*hour);
    }
    console.log(`PASS storage forecast ${name}: predicted deadlines matched actual cycles, invoices and storage state`);
    if(browserRun) console.log('PASS storage card '+name+': visible forecast verified');
  }
}
