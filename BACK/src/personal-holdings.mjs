import {settle} from './wave1.mjs';
import {spendAction} from './wave1-training.mjs';
import profile from '../config/mvp-economy-r5.json' with {type:'json'};

export async function personalHoldings(c,player) {
  const {rows}=await c.query(`SELECT w.corporation_id,w.storage_id,c.name AS company_name,n.name AS storage_name,
    sum(e.remaining)::integer AS units,(w.online AND n.status='AVAILABLE') AS online,w.storage_frozen AS frozen
    FROM wave1_training_events e JOIN wave1_companies w USING(corporation_id)
    JOIN corporations c ON c.id=w.corporation_id JOIN nodes n ON n.id=w.storage_id
    WHERE e.player_id=$1 AND e.remaining>0
    GROUP BY w.corporation_id,c.name,n.id ORDER BY c.name,w.storage_id`,[player]);
  return rows.map(holding=>({...holding,unitPrice:profile.data.sale_price}));
}

export async function disposePersonal(c,player,storage,operation,units,key,fail,departingCompany=null) {
  const buyback=operation==='company_sale' && departingCompany!==null;
  if((!buyback&&!['sell','give'].includes(operation))||!Number.isSafeInteger(units)||units<1||units>100) fail(400,'INVALID_DISPOSAL','Укажите действие и целое количество от 1 до 100');
  // Serialize with due deliveries and re-theft before inspecting stock or applying a receipt.
  await c.query('SELECT singleton FROM wave1_training_target WHERE singleton FOR UPDATE');
  const previous=(await c.query('SELECT storage_id,operation,units,credits FROM wave1_personal_disposals WHERE player_id=$1 AND request_id=$2',[player,key])).rows[0];
  if(previous) {
    if(previous.storage_id!==storage||previous.operation!==operation||previous.units!==units) fail(409,'REQUEST_CONFLICT','Этот запрос уже использован для другой операции');
    return previous;
  }
  const owner=(await c.query(`SELECT w.corporation_id FROM wave1_companies w WHERE w.storage_id=$1 AND EXISTS
    (SELECT 1 FROM wave1_training_events e WHERE e.corporation_id=w.corporation_id AND e.player_id=$2 AND e.remaining>0)`,[storage,player])).rows[0];
  if(!owner) fail(409,'PERSONAL_STOCK','Недостаточно своих данных на этом узле');
  if(departingCompany && departingCompany!==owner.corporation_id) fail(409,'MEMBERSHIP_CHANGED','Это хранилище принадлежит другой компании');
  if(!departingCompany) await settle(c,owner.corporation_id);
  const node=(await c.query(`SELECT w.online,w.storage_frozen,n.status FROM wave1_companies w JOIN nodes n ON n.id=w.storage_id
    WHERE w.storage_id=$1 FOR UPDATE OF w,n`,[storage])).rows[0];
  if(!node.online||node.storage_frozen||node.status!=='AVAILABLE') fail(409,'STORAGE_UNAVAILABLE','Операции с этим хранилищем временно недоступны');
  const {rows:lots}=await c.query(`SELECT id,remaining FROM wave1_training_events WHERE corporation_id=$1 AND player_id=$2 AND remaining>0
    ORDER BY game_ms,id FOR UPDATE`,[owner.corporation_id,player]);
  if(lots.reduce((sum,lot)=>sum+lot.remaining,0)<units) fail(409,'PERSONAL_STOCK','Недостаточно своих данных на этом узле');
  const credits=operation==='give'?0:units*profile.data.sale_price;
  if(buyback) {
    const paid=await c.query('UPDATE corporations SET credits=credits-$2 WHERE id=$1 AND credits >= $2',[departingCompany,credits]);
    if(!paid.rowCount) fail(409,'TREASURY_INSUFFICIENT','В казне недостаточно кредитов для выкупа всех ваших данных');
  }
  if(credits) {
    const time=await c.query("SELECT floor(extract(epoch FROM (clock_timestamp()-epoch))*1000)::bigint AS ms FROM wave1_clock");
    await spendAction(c,player,Number(time.rows[0].ms),fail);
    await c.query('UPDATE players SET personal_credits=personal_credits+$2 WHERE id=$1',[player,credits]);
  }
  if(operation!=='sell') {
    await c.query('UPDATE wave1_companies SET stored_data=stored_data+$2 WHERE corporation_id=$1',[owner.corporation_id,units]);
  }
  let left=units;
  for(const lot of lots) {
    const take=Math.min(left,lot.remaining);
    await c.query('UPDATE wave1_training_events SET remaining=remaining-$2,corporate_remaining=corporate_remaining+$3 WHERE id=$1',[lot.id,take,operation==='sell'?0:take]);
    left-=take;
    if(!left) break;
  }
  const {rows}=await c.query(`INSERT INTO wave1_personal_disposals(player_id,request_id,storage_id,operation,units,credits)
    VALUES($1,$2,$3,$4,$5,$6) RETURNING storage_id,operation,units,credits`,[player,key,storage,operation,units,credits]);
  return rows[0];
}
