import { randomUUID } from 'node:crypto';
import profile from '../config/mvp-economy-r5.json' with {type:'json'};
import { nodeInvestments } from './auction-publication.mjs';
import { hour, closingInvoice, loadMeters, storageTerms } from './recovery.mjs';
import { transferNode } from './node-transfer.mjs';
import { withdraw, depositCorporate } from './storage-lots.mjs';
import { waveMember } from './wave1-authority.mjs';

export function salePrice(invested) {
  return String(BigInt(invested) * BigInt(profile.sale.price_percent_of_invested) / 100n);
}

function managesSales(member) {
  return !!member && (member.actingDirector || ['OWNER','DEPUTY','OFFICER'].includes(member.role));
}

export async function saleTime(c,now) {
  const {rows:[clock]}=await c.query('SELECT paused_ms,total_paused_ms FROM wave1_sale_clock WHERE singleton FOR SHARE');
  return Number(clock.paused_ms ?? now)-Number(clock.total_paused_ms);
}

async function quotes(c,row,meters) {
  const assets=await nodeInvestments(c,row.corporation_id,meters.map(m=>m.id));
  const byId=new Map(meters.map(m=>[m.id,m]));
  return assets.map(a=>({
    node:a.id,name:a.name,invested:a.invested,price:salePrice(a.invested),
    units:a.id===row.storage_id?row.stored_data:byId.get(a.id).units,
  }));
}

export async function saleView(c,row,meters,actorId,now) {
  const id=row.corporation_id;
  const member=await waveMember(c,id,actorId);
  if (!member) return null;
  const offers=(await c.query(`SELECT p.id,p.node_id,p.seller_corporation_id,p.buyer_corporation_id,
    n.name AS node_name,s.name AS seller,b.name AS buyer,p.price::text,p.stored_units,p.expires_ms
    FROM wave1_sale_proposals p JOIN nodes n ON n.id=p.node_id
    JOIN corporations s ON s.id=p.seller_corporation_id JOIN corporations b ON b.id=p.buyer_corporation_id
    WHERE (p.seller_corporation_id=$1 OR p.buyer_corporation_id=$1) AND p.status='OPEN' AND p.expires_ms>$2
    ORDER BY p.created_ms,p.id`,[id,now])).rows;
  const receipts=(await c.query('SELECT result FROM wave1_sale_receipts WHERE buyer_corporation_id=$1 ORDER BY created_ms DESC,proposal_id LIMIT 10',[id])).rows.map(r=>r.result);
  return {now,canManage:managesSales(member),offers,receipts,nodes:managesSales(member)?await quotes(c,row,meters):[]};
}

export async function addNodeArrears(c,company,node,amount) {
  await c.query(`INSERT INTO wave1_node_arrears(node_id,company,amount) VALUES($1,$2,$3)
    ON CONFLICT(node_id) DO UPDATE SET amount=wave1_node_arrears.amount+excluded.amount
    WHERE wave1_node_arrears.company=excluded.company`,[node,company,amount]);
}

export async function repayNodeArrears(c,company,amount) {
  let left=BigInt(amount);
  const {rows}=await c.query('SELECT node_id,amount FROM wave1_node_arrears WHERE company=$1 ORDER BY node_id FOR UPDATE',[company]);
  for(const entry of rows) {
    if(!left) break;
    const balance=BigInt(entry.amount);
    if(left<balance) {
      await c.query('UPDATE wave1_node_arrears SET amount=amount-$2 WHERE node_id=$1',[entry.node_id,String(left)]);
      break;
    }
    await c.query('DELETE FROM wave1_node_arrears WHERE node_id=$1',[entry.node_id]);
    left-=balance;
  }
}

async function handOver(c,s,b,m,quote,at) {
  const seller=s.corporation_id,buyer=b.corporation_id,node=m.id;
  const adopt=m.kind==='storage' && !b.storage_id;
  await c.query('UPDATE nodes SET parent_node_id=$3 WHERE corporation_id=$1 AND parent_node_id=$2',[seller,node,s.gateway_id]);
  await transferNode(c,{nodeId:node,sellerId:seller,buyerId:buyer,buyerGatewayId:b.gateway_id,
    transferredIds:[node],at,purchaseBasis:quote.price,storedUnits:adopt?0:quote.units});
  if(node===s.storage_id) {
    await withdraw(c,seller,quote.units);
    const kept=(await c.query("SELECT * FROM wave1_meter WHERE corporation_id=$1 AND kind='storage' ORDER BY node_id LIMIT 1",[seller])).rows[0];
    await c.query(`UPDATE wave1_companies SET storage_id=$2,stored_data=$3,online=$4,next_storage=$5,auto_sell=$6
      WHERE corporation_id=$1`,[seller,kept?.node_id??null,kept?.units??0,kept?.running_since!=null,kept?.cycle_ms??at+hour,kept?.selling??false]);
    if(kept) {
      await c.query('UPDATE wave1_meter SET units=0,cycle_ms=NULL WHERE node_id=$1',[kept.node_id]);
      await depositCorporate(c,seller,kept.units,at,'LOT_UNLOAD');
    }
    await c.query(`UPDATE wave1_training SET state=jsonb_build_object('phase','known','version',coalesce((state->>'version')::integer,0)+1,
      'due',null,'accessUntil',null,'reserved',0,'member',null,'owner',null,'game',null,'message','Владелец хранилища изменился.')
      WHERE corporation_id=$1 OR state->>'target'=$1::text`,[seller]);
  }
  if(adopt) {
    await c.query('UPDATE wave1_companies SET storage_id=$2,stored_data=$3,online=false,auto_sell=false,next_storage=$4 WHERE corporation_id=$1',[buyer,node,quote.units,at+hour]);
    await depositCorporate(c,buyer,quote.units,at,'LOT_DELIVERY');
  }
  if(m.kind==='gpu') {
    await c.query(`UPDATE wave1_companies SET gpu_id=(SELECT node_id FROM wave1_meter WHERE corporation_id=$1 AND kind='gpu' ORDER BY node_id LIMIT 1)
      WHERE corporation_id=$1 AND gpu_id=$2`,[seller,node]);
    await c.query('UPDATE wave1_companies SET gpu_id=coalesce(gpu_id,$2) WHERE corporation_id=$1',[buyer,node]);
  }
}

export async function acceptSale(c,buyer,actor,cmd,at,saleNow,fail) {
  if(!managesSales(await waveMember(c,buyer,actor))) fail(403,'ROLE_REQUIRED','Покупку подтверждает руководитель');
  const id=cmd.proposalId;
  const {rows:[p]}=await c.query('SELECT * FROM wave1_sale_proposals WHERE id=$1 AND buyer_corporation_id=$2 FOR UPDATE',[id,buyer]);
  if(!p) fail(404,'SALE_NOT_FOUND','Предложение не найдено');
  if(cmd.action==='accept') {
    const prior=(await c.query('SELECT result FROM wave1_sale_receipts WHERE buyer_corporation_id=$1 AND request_id=$2',[buyer,cmd.requestId])).rows[0]?.result;
    if(prior) {
      if(prior.proposalId!==id || prior.units!==cmd.units || prior.price!==cmd.price || prior.debt!==cmd.debt)
        fail(409,'REQUEST_CONFLICT','Этот запрос подтверждал другие условия');
      return prior;
    }
  }
  if(p.status!=='OPEN' || Number(p.expires_ms)<=saleNow) fail(409,'SALE_CLOSED','Предложение уже закрыто');
  const seller=p.seller_corporation_id,node=p.node_id;
  const {rows}=await c.query('SELECT * FROM wave1_companies WHERE corporation_id IN ($1,$2) ORDER BY corporation_id FOR UPDATE',[seller,buyer]);
  const s=rows.find(r=>r.corporation_id===seller),b=rows.find(r=>r.corporation_id===buyer);
  const m=(await loadMeters(c,s)).find(v=>v.id===node);
  const asset=(await nodeInvestments(c,seller,[node]))[0];
  const n=(await c.query('SELECT status,is_gateway FROM nodes WHERE id=$1 FOR UPDATE',[node])).rows[0];
  if(!asset||!m||n.is_gateway||['SOLD','ARCHIVED'].includes(n.status)) fail(409,'NODE_UNAVAILABLE','Узел недоступен');
  const locked=await c.query("SELECT 1 FROM wave1_auction_lots WHERE corporation_id=$1 AND status='open' AND assets @> $2::jsonb",[seller,JSON.stringify([{id:node}])]);
  if(locked.rowCount) fail(409,'ASSETS_LOCKED','Узел выставлен на торги');
  if(node===s.storage_id && (await c.query(`SELECT 1 FROM wave1_training WHERE state->>'phase' IN ('playing','transferring')
    AND (corporation_id=$1 OR state->>'target'=$1::text) LIMIT 1`,[seller])).rowCount) fail(409,'NODE_BUSY','Хранилище участвует в рейде');
  const arrears=BigInt((await c.query('SELECT amount FROM wave1_node_arrears WHERE company=$1 AND node_id=$2',[seller,node])).rows[0]?.amount??0);
  const pending=BigInt((await c.query("SELECT coalesce(sum(amount),0) AS total FROM wave1_sale_debts WHERE buyer=$1 AND node_id=$2 AND status='pending'",[seller,node])).rows[0].total);
  const closing=closingInvoice(m,at);
  const quote={proposalId:id,node,name:asset.name,price:salePrice(asset.invested),units:node===s.storage_id?s.stored_data:m.units,
    debt:String(arrears+pending+BigInt(closing))};
  if(m.kind==='storage' && quote.units>storageTerms(m.level).capacity) fail(409,'STORAGE_CAPACITY','Данные не помещаются на узле');
  if(cmd.action==='preview') return quote;
  if(quote.price!==cmd.price || quote.units!==cmd.units || quote.debt!==cmd.debt)
    return {error:{code:quote.price!==cmd.price?'PRICE_CHANGED':'SALE_QUOTE_CHANGED',message:'Условия покупки изменились'},preview:quote};
  const debit=await c.query('UPDATE corporations SET credits=credits-$2 WHERE id=$1 AND credits >= $2::numeric+$3::numeric RETURNING credits',[buyer,quote.price,b.reserved_credits]);
  if(!debit.rowCount) fail(409,'INSUFFICIENT_FUNDS','Свободных кредитов недостаточно для покупки');
  const credit=await c.query('UPDATE corporations SET credits=credits+$2 WHERE id=$1 RETURNING credits',[seller,quote.price]);
  await handOver(c,s,b,m,quote,at);
  if(arrears) {
    const updated=await c.query(`UPDATE wave1_companies SET debt=debt-$2,
      auction_case=CASE WHEN debt=$2 THEN NULL ELSE auction_case END,
      auction_due=CASE WHEN debt=$2 THEN NULL ELSE auction_due END,
      auction_state=CASE WHEN debt=$2 THEN 'none' ELSE auction_state END WHERE corporation_id=$1 AND debt >= $2`,[seller,String(arrears)]);
    if(!updated.rowCount) throw Error('Node arrears exceed company debt');
    await c.query('DELETE FROM wave1_node_arrears WHERE company=$1 AND node_id=$2',[seller,node]);
  }
  await c.query("UPDATE wave1_sale_debts SET status='transferred' WHERE buyer=$1 AND node_id=$2 AND status='pending'",[seller,node]);
  const clock=(await c.query('SELECT paused_ms FROM wave1_sale_clock WHERE singleton')).rows[0];
  if(quote.debt!=='0') await c.query(`INSERT INTO wave1_sale_debts(proposal,node_id,buyer,amount,due_ms,status)
    VALUES($1,$2,$3,$4,$5,'pending')`,[id,node,buyer,quote.debt,Number(clock.paused_ms??at)+hour]);
  const result={...quote,requestId:cmd.requestId,status:'ACCEPTED',seller,buyer,at:saleNow,debtDue:quote.debt==='0'?null:saleNow+hour};
  for(const [company,type,amount,balance,key] of [
    [buyer,'SALE_PURCHASE',String(-BigInt(quote.price)),debit.rows[0].credits,'paid'],
    [seller,'SALE_PROCEEDS',quote.price,credit.rows[0].credits,'received'],
    [seller,'SALE_FINAL_INVOICE',0,credit.rows[0].credits,'invoice'],
    [buyer,'SALE_DEBT',0,debit.rows[0].credits,'debt']]) {
    await c.query(`INSERT INTO economy_transactions(id,corporation_id,type,amount,balance_after,entity_id,idempotency_key,details)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,[randomUUID(),company,type,amount,balance,id,'sale:'+id+':'+key,{...result,closing}]);
  }
  await c.query("UPDATE wave1_sale_proposals SET status='ACCEPTED',accepted_by=$2 WHERE id=$1",[id,actor]);
  await c.query('INSERT INTO wave1_sale_receipts(buyer_corporation_id,request_id,proposal_id,result,created_ms) VALUES($1,$2,$3,$4,$5)',[buyer,cmd.requestId,id,result,saleNow]);
  return result;
}

export async function saleCommand(c,row,meters,actorId,cmd,now,fail) {
  const seller=row.corporation_id;
  if (!managesSales(await waveMember(c,seller,actorId))) fail(403,'ROLE_REQUIRED','Предложениями управляет руководитель');
  if (cmd.action==='withdraw') {
    const offer=(await c.query('SELECT id,status FROM wave1_sale_proposals WHERE id=$1 AND seller_corporation_id=$2 FOR UPDATE',[cmd.proposalId,seller])).rows[0];
    if (!offer) fail(404,'SALE_NOT_FOUND','Предложение не найдено');
    if (offer.status==='WITHDRAWN') return offer;
    if (offer.status!=='OPEN') fail(409,'SALE_CLOSED','Предложение уже закрыто');
    await c.query("UPDATE wave1_sale_proposals SET status='WITHDRAWN' WHERE id=$1",[offer.id]);
    return {id:offer.id,status:'WITHDRAWN'};
  }
  const buyer=(await c.query(`SELECT c.id FROM corporations c JOIN wave1_companies w ON w.corporation_id=c.id
    WHERE c.name=$1`,[cmd.buyerName])).rows;
  if (buyer.length!==1) fail(404,'BUYER_NOT_FOUND','Проверьте точное название компании покупателя');
  const buyerId=buyer[0].id;
  if (buyerId===seller) fail(400,'SAME_COMPANY','Выберите другую компанию');
  const prior=(await c.query('SELECT * FROM wave1_sale_proposals WHERE seller_corporation_id=$1 AND request_id=$2',[seller,cmd.requestId])).rows[0];
  if (prior) {
    if (prior.node_id!==cmd.node || prior.buyer_corporation_id!==buyerId || prior.price!==cmd.price || prior.stored_units!==cmd.units)
      fail(409,'REQUEST_CONFLICT','Этот запрос уже использован для других условий');
    return {id:prior.id,status:prior.status,price:prior.price,units:prior.stored_units};
  }
  const asset=(await quotes(c,row,meters.filter(m=>m.id===cmd.node)))[0];
  if (!asset || cmd.node===row.gateway_id) fail(409,'NODE_UNAVAILABLE','Для продажи доступны собственные GPU, хранилища и поддержка');
  const {rows:[node]}=await c.query('SELECT status FROM nodes WHERE id=$1 FOR UPDATE',[cmd.node]);
  if (['SOLD','ARCHIVED'].includes(node.status)) fail(409,'NODE_UNAVAILABLE','Узел недоступен');
  const locked=await c.query("SELECT 1 FROM wave1_auction_lots WHERE corporation_id=$1 AND status='open' AND assets @> $2::jsonb",[seller,JSON.stringify([{id:cmd.node}])]);
  if (locked.rowCount) fail(409,'ASSETS_LOCKED','Узел уже выставлен на торги');
  if (cmd.node===row.storage_id) {
    const raids=await c.query(`SELECT 1 FROM wave1_training WHERE state->>'phase' IN ('playing','transferring')
      AND (state->>'target'=$1::text OR corporation_id=$1::uuid) LIMIT 1`,[seller]);
    if (raids.rowCount) fail(409,'NODE_BUSY','Хранилище участвует в рейде');
  }
  if (cmd.price!==asset.price || cmd.units!==asset.units) fail(409,'SALE_QUOTE_CHANGED','Цена или остаток изменились. Проверьте обновлённые условия');
  const id=randomUUID();
  const result=await c.query(`INSERT INTO wave1_sale_proposals
    (id,request_id,node_id,seller_corporation_id,buyer_corporation_id,invested,price,stored_units,status,created_ms,expires_ms,created_by)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,'OPEN',$9,$10,$11)
    ON CONFLICT (node_id) WHERE status='OPEN' DO NOTHING`,
    [id,cmd.requestId,cmd.node,seller,buyerId,asset.invested,asset.price,asset.units,now,now+24*hour,actorId]);
  if (!result.rowCount) fail(409,'SALE_ALREADY_OPEN','Для узла уже есть открытое предложение');
  return {id,status:'OPEN',price:asset.price,units:asset.units};
}
