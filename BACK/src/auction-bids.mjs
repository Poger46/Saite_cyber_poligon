import {config} from './config.mjs';
import {createHmac,randomUUID} from 'node:crypto';
import {hour} from './recovery.mjs';
import {forecastBidDebts} from './bid-forecast.mjs';
import {withdraw,depositCorporate} from './storage-lots.mjs';

export async function auctionEntry(c,company,lot,kind,amount,balance,at) {
  await c.query(`INSERT INTO economy_transactions(id,corporation_id,type,amount,balance_after,entity_id,idempotency_key,details)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,[randomUUID(),company,kind,String(amount),String(balance),lot,
    'auction:'+kind+':'+lot,{gameMs:at}]);
}

export async function bid(c,row,meters,now,actor,cmd,fail,canSpend) {
  const {lotId,amount,requestId}=cmd;
  if(typeof amount!=='string'||!/^([1-9][0-9]*)$/.test(amount))
    fail(400,'BID_AMOUNT','Ставка должна быть положительным целым числом');
  const company=row.corporation_id, proposed=BigInt(amount);
  const old=(await c.query('SELECT * FROM wave1_bids WHERE company=$1 AND request_id=$2',[company,requestId])).rows[0];
  if(old) {
    if(old.actor!==actor||old.lot!==lotId||old.amount!==amount) fail(409,'REPLAY_CONFLICT','Ключ использован для другой ставки');
    return {...old.receipt,requestId,accepted:true};
  }
  if(!canSpend) fail(403,'ROLE_REQUIRED','Для ставки нужны полномочия руководителя или бухгалтера');
  const lot=(await c.query(`SELECT l.*,leader.name AS leader_name FROM wave1_auction_lots l
    LEFT JOIN corporations leader ON leader.id=l.leader WHERE l.id=$1 FOR UPDATE OF l`,[lotId])).rows[0];
  if(!lot) fail(409,'LOT_CLOSED','Лот недоступен');
  if(lot.status!=='open') {
    const sold=lot.status==='sold';
    const message=sold?'Торги завершены. Победитель — '+lot.leader_name+'. Цена продажи '+lot.price+' кр.':
      'Торги завершены без ставок. Серверы остались у продавца.';
    return {error:{code:'LOT_CLOSED',message},lotResult:{id:lot.id,status:lot.status,
      winner:sold?lot.leader:null,winnerName:sold?lot.leader_name:null,price:sold?lot.price:null}};
  }
  if(Number(lot.closes_ms)<=now) throw Error('Expired auction was not settled');
  if(lot.corporation_id===company) fail(409,'OWN_LOT','Своя компания не участвует в торгах по этому лоту');
  const minimum=lot.leader?BigInt(lot.price)+1n:BigInt(lot.min_bid);
  const ceiling=BigInt(lot.max_bid);
  const market={leader:lot.leader,leaderName:lot.leader_name,price:lot.price,
    minimum:minimum<=ceiling?String(minimum):null,maximum:lot.max_bid};
  if(proposed<minimum||proposed>ceiling) {
    const message=market.minimum?'Допустимая ставка от '+minimum+' до '+ceiling+' кр.':
      'Достигнут потолок '+ceiling+' кр. Повысить ставку больше нельзя.';
    if(market.minimum!==null) {
      // Both tabs replacing the same rejected intent must use one new idempotency key.
      const id=createHmac('sha256',config.tokenSecret)
        .update(JSON.stringify(['replace-bid',company,actor,lotId,requestId])).digest('hex');
      market.replacementRequestId=[id.slice(0,8),id.slice(8,12),'8'+id.slice(13,16),'a'+id.slice(17,20),id.slice(20,32)].join('-');
    }
    return {error:{code:'BID_RANGE',message},market};
  }
  const delta=proposed-(lot.leader===company?BigInt(lot.price):0n);
  const free=BigInt(row.credits)-BigInt(row.reserved_credits)-delta;
  if(free<0n) fail(409,'BID_FUNDS','Свободных кредитов недостаточно для ставки');
  const liabilities=(await c.query(`SELECT l.id,c.name AS seller,l.assumed_debt,
    coalesce(l.debt_due,l.closes_ms+3600000) AS due,
    CASE WHEN l.id=$2 THEN 'proposed' WHEN l.debt_status='pending' THEN 'won' ELSE 'leading' END AS source
    FROM wave1_auction_lots l JOIN corporations c ON c.id=l.corporation_id
    WHERE l.id=$2 OR (l.leader=$1 AND (l.status='open' OR l.debt_status='pending'))
    ORDER BY due,l.id`,[company,lotId])).rows;
  const forecast=forecastBidDebts(row,meters,now,free,liabilities);
  const result={lotId,amount,market,free:String(free),now,existingCase:row.auction_case,existingDebt:String(row.debt),forecast};
  // A moving one-hour checkpoint changes its timestamp on every request.
  // Keep the actual due time for fixed events and compare the economic values of every point.
  const timeline=forecast.map(p=>({...p,at:p.at===now+hour && !p.debts.length && !p.missedBills.length ? '+1h' : p.at}));
  const snapshot=[company,actor,requestId,lotId,amount,market,result.free,result.existingCase,result.existingDebt,timeline];
  result.forecastToken=createHmac('sha256',config.tokenSecret).update(JSON.stringify(snapshot)).digest('hex');
  if(cmd.action==='bid-preview') return result;
  if(cmd.forecastToken!==result.forecastToken) {
    return {error:{code:'BID_PREVIEW_CHANGED',message:'Прогноз нужно подтвердить заново. Если окно не обновилось, обновите страницу.'},preview:result};
  }
  if(lot.leader&&lot.leader!==company) {
    const released=await c.query('UPDATE wave1_companies SET reserved_credits=reserved_credits-$2 WHERE corporation_id=$1 AND reserved_credits>=$2',[lot.leader,lot.price]);
    if(!released.rowCount) throw Error('Missing leading bid reserve');
  }
  await c.query('UPDATE wave1_companies SET reserved_credits=reserved_credits+$2 WHERE corporation_id=$1',[company,String(delta)]);
  await c.query('UPDATE wave1_auction_lots SET leader=$2,price=$3 WHERE id=$1',[lotId,company,amount]);
  Object.assign(result,{requestId,accepted:true});
  await c.query('INSERT INTO wave1_bids VALUES($1,$2,$3,$4,$5,$6,$7)',[company,requestId,actor,lotId,amount,now,result]);
  return result;
}

// Both companies have been settled to the closing instant under the world lock.
export async function awardLot(c,id,at) {
  const l=(await c.query("SELECT * FROM wave1_auction_lots WHERE id=$1 AND status='open' AND leader IS NOT NULL FOR UPDATE",[id])).rows[0];
  if(!l) return;
  const [seller,buyer]=[l.corporation_id,l.leader], ids=l.assets.map(n=>n.id);
  const {rows:[s]}=await c.query('SELECT * FROM wave1_companies WHERE corporation_id=$1 FOR UPDATE',[seller]);
  const {rows:[b]}=await c.query('SELECT * FROM wave1_companies WHERE corporation_id=$1 FOR UPDATE',[buyer]);
  if(s.auction_case!==l.case_id||!s.storage_frozen) throw Error('Lot lost its asset lock');
  const reserved=await c.query('UPDATE wave1_companies SET reserved_credits=reserved_credits-$2 WHERE corporation_id=$1 AND reserved_credits>=$2',[buyer,l.price]);
  if(!reserved.rowCount) throw Error('Winning reserve missing');
  const debit=await c.query('UPDATE corporations SET credits=credits-$2 WHERE id=$1 AND credits>=$2 RETURNING credits',[buyer,l.price]);
  if(!debit.rowCount) throw Error('Winning bid not covered');
  const credit=await c.query('UPDATE corporations SET credits=credits+$2 WHERE id=$1 RETURNING credits',[seller,l.price]);
  await auctionEntry(c,buyer,id,'LOT_PURCHASE',-BigInt(l.price),debit.rows[0].credits,at);
  await auctionEntry(c,seller,id,'LOT_PROCEEDS',l.price,credit.rows[0].credits,at);
  const previousArrears=await c.query("SELECT id FROM wave1_auction_lots WHERE leader=$1 AND debt_status='overdue' AND debt_due<=$2",[seller,l.opened_ms]);
  for(const entry of previousArrears.rows) await c.query("UPDATE wave1_auction_lots SET debt_status='transferred' WHERE id=$1",[entry.id]);
  const soldPrimary=ids.includes(s.storage_id);
  if(soldPrimary) {
    if(s.stored_data!==l.assets.find(n=>n.id===s.storage_id).stored) throw Error('Frozen stock changed');
    await withdraw(c,seller,s.stored_data);
  }
  await c.query(`UPDATE wave1_companies SET gpu_id=CASE WHEN gpu_id=ANY($2) THEN NULL ELSE gpu_id END,
    storage_id=CASE WHEN storage_id=ANY($2) THEN NULL ELSE storage_id END,
    stored_data=CASE WHEN storage_id=ANY($2) THEN 0 ELSE stored_data END,
    debt=debt-$3,storage_frozen=false,auction_case=NULL,auction_state='none',auction_due=NULL
    WHERE corporation_id=$1`,[seller,ids,l.debt_at_open]);
  const primary=b.storage_id??l.assets.find(n=>n.kind==='storage')?.id;
  const gpu=b.gpu_id??l.assets.find(n=>n.kind==='gpu')?.id;
  const nodes=await c.query(`UPDATE nodes SET corporation_id=$2,
    parent_node_id=CASE WHEN parent_node_id=ANY($3) THEN parent_node_id ELSE $4 END
    WHERE corporation_id=$1 AND id=ANY($3)`,[seller,buyer,ids,b.gateway_id]);
  if(nodes.rowCount!==ids.length) throw Error('Frozen asset owner changed');
  await c.query('UPDATE wave1_support SET corporation_id=$2,next_bill=$4,request_id=gen_random_uuid() WHERE corporation_id=$1 AND node_id=ANY($3)',[seller,buyer,ids,at+hour]);
  // Allocate the actual winning price once, in proportion to the recorded investment.
  let weight=0n,allocated=0n;
  for(const n of l.assets) {
    weight+=BigInt(n.invested);
    const cumulative=weight*BigInt(l.price)/BigInt(l.invested);
    const moved=await c.query(`UPDATE wave1_meter SET corporation_id=$2,running_since=NULL,due_ms=$3,accrued=0,
      acquired_ms=$3::bigint-3600000,bought_basis=$4,upgrade_basis=0,units=$5,cycle_ms=NULL,selling=false WHERE node_id=$1 AND corporation_id=$6`,
      [n.id,buyer,at+hour,String(cumulative-allocated),n.id===primary?0:n.stored,seller]);
    if(!moved.rowCount) throw Error('Frozen meter missing');
    allocated=cumulative;
  }
  await c.query(`UPDATE wave1_training SET state=jsonb_build_object('phase','known','version',coalesce((state->>'version')::integer,0)+1,
    'due',null,'accessUntil',null,'reserved',0,'member',null,'owner',null,'game',null,'message','Владелец оборудования изменился.')
    WHERE corporation_id=$1 OR state->>'target'=$1::text`,[seller]);
  // A seller may have won another lot after publishing this one. Keep that
  // equipment outside the frozen lot and promote its warehouse if necessary.
  if(soldPrimary) {
    const rest=(await c.query("SELECT node_id,kind,units FROM wave1_meter WHERE corporation_id=$1 ORDER BY node_id",[seller])).rows;
    const kept=rest.find(n=>n.kind==='storage'), keptGpu=rest.find(n=>n.kind==='gpu');
    if(kept||keptGpu) {
      await c.query('UPDATE wave1_companies SET gpu_id=coalesce(gpu_id,$2),storage_id=$3,stored_data=$4 WHERE corporation_id=$1',[seller,keptGpu?.node_id??null,kept?.node_id??null,kept?.units??0]);
      if(kept) {
        await c.query('UPDATE wave1_meter SET units=0,cycle_ms=NULL WHERE node_id=$1',[kept.node_id]);
        await depositCorporate(c,seller,kept.units,at,'LOT_UNLOAD');
      }
    }
  }
  const stock=b.storage_id?0:l.assets.find(n=>n.id===primary)?.stored??0;
  await c.query('UPDATE wave1_companies SET gpu_id=$2,storage_id=$3,stored_data=stored_data+$4 WHERE corporation_id=$1',[buyer,gpu,primary,stock]);
  await depositCorporate(c,buyer,stock,at,'LOT_DELIVERY');
  await c.query("UPDATE wave1_auction_lots SET status='sold',transferred_ms=$2,debt_due=$3,debt_status='pending',kit_eligible=NOT EXISTS(SELECT 1 FROM wave1_meter WHERE corporation_id=$4) WHERE id=$1",[id,at,at+hour,seller]);
}
