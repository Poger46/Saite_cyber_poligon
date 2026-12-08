import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {settle} from '../src/wave1.mjs';
import {checkCompanyData} from './wave1-company-data.mjs';
import {waveActions} from './wave1-test-actions.mjs';
import {checkMixed} from './wave1-mixed.mjs';

const hour=3600000;
async function auditLedger({db,request,company,invite}) {
  const orgs={};
  for(const name of ['auto','upgrade','manual','late']) {
    const org=await company('Audit '+name);
    const token=await invite(org,name,'OWNER');
    const opening=(await request('/me',null,token)).wave;
    assert.deepEqual([opening.credits,opening.storedData],['2500',40]);
    orgs[name]=org;
    if(name==='upgrade') {
      const node=opening.recovery.nodes.find(n=>n.primary).id;
      const payment={node,requestId:randomUUID(),credits:480,data:23,priceCredits:480,priceData:23,previousCredits:0,previousData:0};
      const receipt=await request('/wave1/storage-upgrade',payment,token);
      assert.equal(receipt.level,2);
      const next=(await request('/me',null,token)).wave.recovery.storageUpgrade;
      const input={...payment,requestId:randomUUID(),credits:1,data:0,priceCredits:next.credits,priceData:next.data};
      const refusal=await request('/wave1/storage-upgrade',input,token,409);
      console.log('OBS upgrade L2 -> L3 quote='+next.credits+'/'+next.data+' payment='+refusal.error.code);
    }
    if(['auto','upgrade'].includes(name)) await request('/wave1/storage-mode',{mode:'auto'},token);
  }
  const c=await db.connect();
  try {
    await c.query('BEGIN');
    // Keep scheduled workers out while replaying two different tick schedules on the same game clock.
    await c.query('SELECT singleton FROM wave1_training_target WHERE singleton FOR UPDATE');
    const {rows:[clock]}=await c.query('SELECT floor(extract(epoch FROM(clock_timestamp()-epoch))*1000) AS ms FROM wave1_clock');
    const base=Number(clock.ms)+60000;
    const {rows:[upgradeStart]}=await c.query(`SELECT m.running_since-w.born_ms AS delay_ms
      FROM wave1_companies w JOIN wave1_meter m ON m.node_id=w.storage_id WHERE w.corporation_id=$1`,[orgs.upgrade.id]);
    const jump=n=>c.query("UPDATE wave1_clock SET epoch=clock_timestamp()-$1::bigint*interval '1 millisecond'",[base+n*hour]);
    async function read(name) {
      const id=orgs[name].id;
      const r=await settle(c,id);
      const {rows:[stats]}=await c.query(`SELECT sum(amount)::text AS total,
        coalesce(sum(amount) FILTER(WHERE type='STORAGE_INCOME'),0)::int AS income,
        -coalesce(sum(amount) FILTER(WHERE type='NODE_UPKEEP'),0)::int AS upkeep
        FROM economy_transactions WHERE corporation_id=$1`,[id]);
      assert.equal(BigInt(stats.total),BigInt(r.credits),'ledger must reconcile: '+name);
      const {rows:[w]}=await c.query('SELECT auction_state,auction_due,stored_data FROM wave1_companies WHERE corporation_id=$1',[id]);
      const {rows:[lots]}=await c.query("SELECT count(*)::int AS lots FROM wave1_auction_lots WHERE corporation_id=$1",[id]);
      return {cash:Number(r.credits),stock:r.storedData,debt:r.debt,online:r.online,income:stats.income,
        upkeep:stats.upkeep,state:w.auction_state,dueHour:w.auction_due==null?null:Math.round((Number(w.auction_due)-base)/hour),lots:lots.lots};
    }
    for(const n of [250,251,419,420,444,445]) {
      await jump(n);
      const r=await read('manual');
      console.log('OBS manual h='+n+' '+JSON.stringify(r));
    }
    await jump(2160);
    const outcomes={};
    for(const name of Object.keys(orgs)) {
      const state=outcomes[name]=await read(name);
      console.log('OBS day90 '+name+' '+JSON.stringify(state));
      assert.deepEqual(await read(name),state);
    }
    for(const [name,opening,contribution,level] of [['auto',40,0,1],['upgrade',17,480,2]]) {
      const r=outcomes[name];
      // One storage alternates between making five units and selling five per hourly cycle.
      const sales=r.income/45;
      assert.ok(Number.isInteger(sales));
      assert.equal(opening+5*(2160-sales)-5*sales,r.stock);
      assert.equal(r.cash,2500-contribution+r.income-r.upkeep);
      const beforeUpgrade=name==='upgrade'?Number(upgradeStart.delay_ms):0;
      const chargeUnits=(6+4*level)*2160*hour-4*beforeUpgrade;
      const {rows:[carry]}=await c.query('SELECT sum(accrued) AS units FROM wave1_meter WHERE corporation_id=$1',[orgs[name].id]);
      assert.equal(r.upkeep,Math.floor(chargeUnits/hour));
      assert.equal(Number(carry.units),chargeUnits%hour);
      assert.equal(r.debt,0);
    }
    if(outcomes.manual.state!==outcomes.late.state || outcomes.manual.debt!==outcomes.late.debt ||
        outcomes.manual.lots!==outcomes.late.lots)
      console.log('FINDING identical starting fleets diverge between timely settlement and a single 90-day catch-up');
    console.log('PASS daily accounting: 2160 storage cycles, node invoices, ledger, data and repeated settlement');
  } finally {
    try {await c.query('ROLLBACK');} finally {c.release();}
  }
}

async function auditPayroll({db,request,company,invite}) {
  const org=await company('Audit payroll');
  const owner=await invite(org,'pay_owner','OWNER',true);
  await invite(org,'pay_member','MEMBER');
  const {me,one,access}=waveActions(db,request);
  const start=await me(owner);
  const member=start.corporation.members.find(m=>m.id===start.player.id);
  await request('/corporations/members/'+member.id+'/payroll',
    {version:member.payroll_version,hack_credit_pct:25,purchase_pay:20,upgrade_pay:30},owner,200,'PATCH');
  const funds=async()=>{
    const s=await me(owner);
    return [Number(s.wave.credits),Number(s.player.personalCredits)];
  };
  const initial=await funds();
  await access(org,owner);
  const won=await funds();
  assert.deepEqual(won,[initial[0]+450,initial[1]+150]);
  const journal=await one('SELECT sum(amount)::text AS total FROM economy_transactions WHERE corporation_id=$1',[org.id]);
  console.log('OBS reward reconciliation: treasury='+won[0]+' economic ledger='+journal.total+' gap='+(won[0]-Number(journal.total)));
  const support={requestId:randomUUID()};
  await request('/wave1/support',support,owner);
  await request('/wave1/support',support,owner);
  assert.deepEqual(await funds(),[won[0]-520,won[1]+20]);
  const node=start.wave.recovery.nodes.find(n=>n.primary).id;
  const payment={node,requestId:randomUUID(),credits:480,data:23,priceCredits:480,priceData:23,previousCredits:0,previousData:0};
  await request('/wave1/storage-upgrade',payment,owner);
  await request('/wave1/storage-upgrade',payment,owner);
  assert.deepEqual(await funds(),[won[0]-1030,won[1]+50]);
  console.log('PASS L2 award 450/150, purchase salary 20 and upgrade salary 30 paid once each on replay');
}

export async function checkEconomy(ctx,suite) {
  if(suite==='payroll') return auditPayroll(ctx);
  if(suite==='requests') return checkCompanyData(ctx);
  if(suite==='transfers') return assert.equal(await checkMixed(ctx),true);
  assert.equal(suite,'ledger');
  return auditLedger(ctx);
}
