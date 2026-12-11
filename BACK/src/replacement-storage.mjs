import { createHash, randomUUID } from 'node:crypto';
import profile from '../config/mvp-economy-r5.json' with {type:'json'};
import { hour,storageTerms,upkeepForNextDay } from './recovery.mjs';
import { activePayroll } from './payroll.mjs';
import { waveMember } from './wave1-authority.mjs';
import { spendAction } from './wave1-training.mjs';

// Use the original sale ledger as evidence, including sales completed before this feature.
export async function replacementSale(c,row,meters) {
  if(row.storage_id || row.debt || row.storage_frozen || meters.some(m=>m.kind==='storage')) return null;
  const {rows:[last]}=await c.query(`SELECT e.type,e.entity_id FROM economy_transactions e
    LEFT JOIN wave1_sale_proposals p ON e.type='SALE_PROCEEDS' AND p.id=e.entity_id
    LEFT JOIN wave1_meter sold ON sold.node_id=p.node_id
    LEFT JOIN wave1_auction_lots l ON e.type='LOT_PROCEEDS' AND l.id=e.entity_id
    WHERE e.corporation_id=$1 AND ((p.status='ACCEPTED' AND sold.kind='storage')
      OR (l.status='sold' AND (l.kit_eligible OR l.assets @> '[{"kind":"storage"}]'::jsonb)))
    ORDER BY e.created_at DESC,e.id DESC LIMIT 1`,[row.corporation_id]);
  return last?.type==='SALE_PROCEEDS'?last.entity_id:null;
}

export async function buyReplacement(c,row,meters,now,actor,cmd,fail,ledger) {
  const company=row.corporation_id;
  if(!(await waveMember(c,company,actor))?.canSpend) fail(403,'ROLE_REQUIRED','Покупку подтверждает руководитель или бухгалтер');
  const prior=(await c.query('SELECT actor,payload,result FROM wave1_recovery_receipts WHERE corporation_id=$1 AND request_id=$2',[company,cmd.requestId])).rows[0];
  if(prior) {
    if(prior.actor!==actor || prior.payload.action!=='replace-storage' || prior.payload.sale!==cmd.sale ||
      (cmd.action==='confirm' && prior.payload.quote!==cmd.quote)) fail(409,'REPLAY_CONFLICT','Этот ключ использован для другой покупки');
    return {receipt:prior.result};
  }
  if(await replacementSale(c,row,meters)!==cmd.sale) fail(409,'REPLACEMENT_UNAVAILABLE','Замена доступна после продажи последнего склада и погашения долга');
  const {rows:[slots]}=await c.query('SELECT server_slot_limit,(SELECT count(*) FROM nodes WHERE corporation_id=$1) AS used FROM corporations WHERE id=$1',[company]);
  if(Number(slots.used)>=slots.server_slot_limit) fail(409,'SERVER_LIMIT','Нет места для нового сервера');
  const {managed,member}=await activePayroll(c,company,actor);
  const price=profile.servers.storage.P, workPay=managed?member.purchase_pay:0;
  const after=BigInt(row.credits)-BigInt(row.reserved_credits)-BigInt(price)-BigInt(workPay);
  if(after<0n) fail(409,'NOT_ENOUGH_CREDITS',`Для покупки хранилища не хватает ${-after} кр.`);
  const online=meters.some(m=>m.kind==='gpu' && m.since!==null);
  const terms=storageTerms(1),due=now+hour;
  const dayCost=upkeepForNextDay(meters,now)+(online?24*terms.upkeep:0);
  const preview={sale:cmd.sale,price,data:0,workPay,capacity:terms.capacity,production:terms.production,
    upkeep:terms.upkeep,online,freeAfter:String(after),dayCost,missing:String(after<BigInt(dayCost)?BigInt(dayCost)-after:0n)};
  const quote=createHash('sha256').update(JSON.stringify(preview)).digest('hex');
  if(cmd.action==='preview'||cmd.quote!==quote) return {preview,quote};
  await spendAction(c,actor,now,fail);
  const node=randomUUID();
  await c.query(`INSERT INTO nodes(id,corporation_id,owner_type,name,server_type,difficulty,parent_node_id,visibility)
    VALUES($1,$2,'PLAYER','Хранилище L1','INFORMATION',1,$3,'BEHIND_GATEWAY')`,[node,company,row.gateway_id]);
  await c.query(`INSERT INTO wave1_meter(node_id,corporation_id,kind,due_ms,running_since,acquired_ms,bought_basis)
    VALUES($1,$2,'storage',$3,$4,$5,$6)`,[node,company,online?due:null,online?now:null,now,price]);
  await c.query(`UPDATE wave1_companies SET storage_id=$2,stored_data=0,mode='accumulate',auto_sell=false,
    online=$3,next_storage=$4 WHERE corporation_id=$1`,[company,node,online,due]);
  const {rows:[balance]}=await c.query('UPDATE corporations SET credits=credits-$2 WHERE id=$1 RETURNING credits',[company,price]);
  await ledger(c,company,'SERVER_PURCHASE',-price,balance.credits,node,cmd.requestId);
  const receipt={requestId:cmd.requestId,sale:cmd.sale,node,price,data:0,workPay,units:0,capacity:terms.capacity,
    online,at:now,firstCycle:online?due:null,firstBill:online?due:null};
  await c.query('INSERT INTO wave1_recovery_receipts VALUES($1,$2,$3,$4,$5)',[company,cmd.requestId,actor,
    {action:'replace-storage',sale:cmd.sale,quote},receipt]);
  return {receipt,created:true};
}
