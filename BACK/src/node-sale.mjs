import { randomUUID } from 'node:crypto';
import profile from '../config/mvp-economy-r5.json' with {type:'json'};
import { nodeInvestments } from './auction-publication.mjs';
import { hour } from './recovery.mjs';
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
  return {now,canManage:managesSales(member),offers,nodes:managesSales(member)?await quotes(c,row,meters):[]};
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
