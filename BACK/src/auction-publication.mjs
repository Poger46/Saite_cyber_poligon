import {randomUUID} from 'node:crypto';
import {hour} from './recovery.mjs';

export function beginCase(row,now) {
  row.auction_case=randomUUID();
  row.auction_state='awaiting';
  row.auction_due=now+7*24*hour;
}
export function clearCase(row) {
  row.auction_case=null;
  row.auction_state='none';
  row.auction_due=null;
}
export async function nodeInvestments(c,companyId,ids) {
  return (await c.query(`SELECT n.id,n.name,coalesce(m.equipment_level,1) AS level,m.upgrade_project AS project,
    (coalesce(m.upgrade_basis,0)+CASE WHEN m.acquired_ms IS NOT NULL THEN m.bought_basis ELSE coalesce(-sum(e.amount) FILTER(WHERE e.amount<0),0) END)::text AS invested
    FROM nodes n LEFT JOIN wave1_meter m ON m.node_id=n.id LEFT JOIN economy_transactions e ON e.entity_id=n.id
      AND e.corporation_id=n.corporation_id AND e.type IN ('SERVER_PURCHASE','SERVER_UPGRADE')
    WHERE n.id=ANY($1::uuid[]) AND n.corporation_id=$2 GROUP BY n.id,m.node_id ORDER BY n.id`,[ids,companyId])).rows;
}
export async function lotTerms(c,row,meters) {
  const ids=meters.map(m=>m.id);
  const assets=await nodeInvestments(c,row.corporation_id,ids);
  if(assets.length!==ids.length) throw Error('Auction asset ownership changed');
  const invested=assets.reduce((sum,n)=>sum+BigInt(n.invested),0n);
  const carry=Math.ceil(meters.reduce((sum,m)=>sum+m.accrued,0)/hour);
  const debt=BigInt(row.debt), assumed=debt+BigInt(carry);
  const lower=invested/10n-assumed;
  const min=lower>debt?lower:debt;
  const max=invested*3n/4n-assumed;
  return {assets:assets.map(n=>({...n,kind:meters.find(m=>m.id===n.id).kind,
    stored:n.id===row.storage_id?row.stored_data:meters.find(m=>m.id===n.id).units})),invested:String(invested),assumed:String(assumed),
    min:String(min),max:String(max),allowed:min>0n&&max>=min,carry};
}
// Called only while settlement holds the company and treasury locks.
export async function publishLot(c,row,meters,now,actor,reason) {
  if(!row.debt || row.online || row.storage_frozen || meters.some(m=>m.since!==null))
    throw Error('Invalid auction transition');
  const terms=await lotTerms(c,row,meters);
  row.auction_due=null;
  if(!terms.allowed) {row.auction_state='blocked';return null;}
  const lot=randomUUID(), closes=now+24*hour;
  await c.query(`INSERT INTO wave1_auction_lots
    (id,corporation_id,case_id,opened_ms,closes_ms,opened_by,reason,status,assets,invested,debt_at_open,assumed_debt,min_bid,max_bid)
    VALUES($1,$2,$3,$4,$5,$6,$7,'open',$8,$9,$10,$11,$12,$13)`,
    [lot,row.corporation_id,row.auction_case,now,closes,actor,reason,JSON.stringify(terms.assets),
     terms.invested,row.debt,terms.assumed,terms.min,terms.max]);
  row.storage_frozen=true;row.auction_state='open';row.auction_due=closes;
  await c.query("UPDATE wave1_sale_proposals SET status='WITHDRAWN' WHERE seller_corporation_id=$1 AND node_id=ANY($2::uuid[]) AND status='OPEN'",[row.corporation_id,terms.assets.map(a=>a.id)]);
  return lot;
}
export async function advanceCase(c,row,meters,now) {
  if(!row.debt) {if(row.auction_case&&row.auction_state!=='open') clearCase(row);return;}
  if(!row.auction_case) beginCase(row,now);
  if(row.auction_due===null||Number(row.auction_due)>now) return;
  if(row.auction_state==='open') {
    await c.query("UPDATE wave1_auction_lots SET status='unsold' WHERE corporation_id=$1 AND case_id=$2 AND status='open'",[row.corporation_id,row.auction_case]);
    row.storage_frozen=false;row.auction_state='unsold';row.auction_due=null;
  } else if(!row.storage_frozen) {
    await publishLot(c,row,meters,now,null,row.auction_state==='recovering'?'recovery_timeout':'response_timeout');
  }
}
export async function publicLots(c,now) {
  return (await c.query(`SELECT l.id,c.name,l.corporation_id,l.opened_ms,l.closes_ms,l.assets,
    l.invested,l.debt_at_open,l.assumed_debt,l.min_bid,l.max_bid,l.leader,l.price,leader.name AS leader_name
    FROM wave1_auction_lots l JOIN corporations c ON c.id=l.corporation_id
    LEFT JOIN corporations leader ON leader.id=l.leader WHERE l.status='open' AND l.closes_ms>$1 ORDER BY l.closes_ms,l.id`,[now])).rows;
}
