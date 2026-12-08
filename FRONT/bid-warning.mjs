const hour = 3600000;
const sources = {proposed:'ваша ставка', leading:'ведущая ставка', won:'уже выигран'};
const nodes = {gpu:'GPU', support:'сервер поддержки', storage:'хранилище'};

function element(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

export function confirmBid(preview, previous=null, retryChanged=false) {
  const dialog = document.createElement('dialog');
  dialog.id = 'bidWarning';
  dialog.className = 'card';
  dialog.setAttribute('aria-labelledby', 'bidWarningTitle');
  dialog.style.cssText = 'color:inherit;width:min(600px,94vw);max-height:88vh;overflow:auto';
  const title = element('h2', 'Подтвердить ставку ' + preview.amount + ' кр.?');
  title.id = 'bidWarningTitle';
  const last = preview.forecast.at(-1);
  const opening = preview.forecast.find(p => p.opensCase);
  const after = at => 'через ' + Math.ceil((at-preview.now)/60000) + ' игровых мин.';
  dialog.append(title);
  if (preview.market) {
    const market=preview.market;
    const leader=market.leader ? 'Лидирует '+market.leaderName+' со ставкой '+market.price+' кр.' : 'Пока нет ставок.';
    dialog.append(element('p', leader+' Минимальная ставка '+market.minimum+' кр.'));
  }
  if (retryChanged) dialog.append(element('strong', 'Ставка не была принята. Прогноз изменился. Для отправки подтвердите новый расчёт.'));
  if (previous) {
    dialog.append(element('strong', 'Прогноз изменился. Для ставки требуется новое подтверждение.'));
    if (previous.free !== preview.free) dialog.append(element('p',
      'Свободно после резерва по прежнему расчёту ' + previous.free + ' кр., теперь ' + preview.free + ' кр.'));
    const currentLots = new Set(preview.forecast.flatMap(point => point.lots));
    for (const debt of previous.forecast.flatMap(point => point.debts)) {
      if (!currentLots.has(debt.id)) dialog.append(element('p', 'Из расчёта выбыл лот ' + debt.seller + ' · ' + debt.id.slice(0,8)));
    }
  }
  dialog.append(element('p', 'После резерва свободно ' + preview.free + ' кр.'));
  const caseText = preview.existingCase
    ? 'У компании уже открыто дело на ' + preview.existingDebt + ' кр.'
    : opening ? 'Откроется дело на ' + opening.caseDebt + ' кр. ' + after(opening.at)
              : 'Дело о банкротстве не откроется.';
  dialog.append(element('strong', caseText));
  if ((preview.existingCase || opening) && last.caseDebt !== (opening?.caseDebt ?? preview.existingDebt)) {
    dialog.append(element('p', 'К концу прогноза долг по делу составит ' + last.caseDebt + ' кр.'));
  }
  dialog.append(element('p', 'Расчёт предполагает победу по всем ведущим ставкам, текущие счета за содержание и отсутствие будущих доходов, ручных расходов и погашений. Долг лота списывается через игровой час после передачи серверов.'));
  for (const point of preview.forecast) {
    const heading = point.at === preview.now + hour ? 'Через час после ставки' : 'Платежи ' + after(point.at);
    dialog.append(element('h3', heading));
    if (point.debts.length || point.missedBills.length) {
      const list = document.createElement('ul');
      for (const debt of point.debts) {
        const status = debt.status === 'paid' ? 'будет оплачен' : 'уйдёт в просрочку';
        list.append(element('li', debt.seller + ' · лот ' + debt.id.slice(0,8) + ' (' + sources[debt.source] + ') — ' + debt.amount + ' кр., ' + status));
      }
      for (const bill of point.missedBills) {
        list.append(element('li', 'Содержание · ' + nodes[bill.kind] + ' ' + bill.node.slice(0,8) + ' — ' + bill.amount + ' кр. в просрочке'));
      }
      dialog.append(list);
    } else dialog.append(element('p', 'В этот момент платежей по лотам нет.'));
    dialog.append(element('p', 'Свободно после списаний ' + point.available + ' кр. · Долг по делу ' + point.caseDebt + ' кр.'));
  }
  const form = document.createElement('form');
  form.method = 'dialog';
  const cancel = element('button', 'Отмена'), submit = element('button', 'Сделать ставку');
  cancel.value = 'cancel'; cancel.className = 'ghost'; cancel.autofocus = true;
  submit.value = 'bid';
  form.append(cancel, submit);
  dialog.append(form);
  document.body.append(dialog);
  return new Promise(resolve => {
    dialog.addEventListener('close', () => {
      dialog.remove();
      resolve(dialog.returnValue === 'bid');
    }, {once:true});
    dialog.showModal();
  });
}

// Keep each confirmed command separately so different lots and tabs survive a reload.
export function bidOutbox(storage, player, company) {
  const prefix='auction-bid:'+player+':'+company+':';
  function pending() {
    return Object.keys(storage).filter(k=>k.startsWith(prefix)).map(k=>JSON.parse(storage.getItem(k))).filter(Boolean);
  }
  async function send(command, post) {
    if(command.action!=='bid') return post(command);
    const key=prefix+command.requestId;
    const saved=JSON.stringify(command);
    storage.setItem(key,saved);
    const clear=()=>{ if(storage.getItem(key)===saved) storage.removeItem(key); };
    try {
      const receipt=await post(command);
      if(receipt?.accepted!==true || receipt.requestId!==command.requestId ||
         receipt.lotId!==command.lotId || receipt.amount!==command.amount) throw Error('Квитанция не получена');
      clear();
      return receipt;
    } catch(error) {
      // Only a definitive business rejection or a matching receipt resolves an attempt.
      if([400,403,409].includes(error.status) && ['BID_PREVIEW_CHANGED','BID_RANGE','BID_FUNDS','LOT_CLOSED','ROLE_REQUIRED',
          'OWN_LOT','REPLAY_CONFLICT','BID_AMOUNT'].includes(error.code)) {
        clear();
        throw error;
      }
      throw Error('Ответ по ставке '+command.amount+' кр. не подтверждён. В корпорации нажмите «Повторить отправку».');
    }
  }
  return {pending,send};
}

export async function placeReviewedBid(send, isCurrent, savedCommand=null) {
  let quote=null, previous=null, confirmation=savedCommand;
  if (!confirmation) quote=await send({action:'bid-preview'});
  while (isCurrent()) {
    if (!confirmation) {
      if (!await confirmBid(quote,previous,Boolean(savedCommand && !previous)) || !isCurrent()) return false;
      confirmation={action:'bid',forecastToken:quote.forecastToken};
    }
    try {
      return await send(confirmation);
    } catch (error) {
      if (error.code !== 'BID_PREVIEW_CHANGED' || !error.preview) throw error;
      previous=quote;
      quote=error.preview;
      confirmation=null;
    }
  }
  return false;
}

export async function placeAuctionBid(lot, sendForAmount, isCurrent, saved=null) {
  let minimum, promptText, requestId=saved?.requestId;
  if (!saved) {
    minimum=lot.leader ? String(BigInt(lot.price)+1n) : lot.min_bid;
    promptText='Ставка в кредитах · от '+minimum+' до '+lot.max_bid;
  }
  while (isCurrent()) {
    const amount=saved ? saved.amount : window.prompt(promptText,minimum)?.trim();
    if (!amount) return false;
    try {
      return await placeReviewedBid(sendForAmount(amount,requestId),isCurrent,saved);
    } catch (error) {
      if (!isCurrent()) return false;
      const message=(saved?'Ставка '+amount+' кр. не принята. ':'')+error.message;
      if (error.code==='LOT_CLOSED' && error.lotResult) {
        window.alert(message);
        return false;
      }
      if (error.code!=='BID_RANGE' || !error.market) throw error;
      minimum=error.market.minimum;
      if (minimum===null) {
        window.alert(message);
        return false;
      }
      // A replacement amount starts a new preview and must be confirmed separately.
      requestId=error.market.replacementRequestId;
      saved=null;
      promptText=message+' Введите сумму для нового прогноза.';
    }
  }
  return false;
}
