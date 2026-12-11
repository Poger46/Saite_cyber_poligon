import {clientUUID} from './live-sync.mjs';
const gateway=new URLSearchParams(location.search).get('gateway');
const tree=document.querySelector('#segmentTree');
const title=document.querySelector('#segmentTitle');
const status=document.querySelector('#segmentStatus');
const types={INFRASTRUCTURE:'Инфраструктура',INFORMATION:'Хранилище'};
let revision=0, refreshTimer, expiryTimer;
let sending=false, requested=10;
const selected=location.hash.startsWith('#node-')?location.hash.slice(6):null;
let focusedSelection=false;
const feedback=document.querySelector('#raidFeedback');

function clear(message) {
  title.textContent='Внутренняя сеть';
  tree.replaceChildren();
  feedback.textContent='';
  status.textContent=message;
}

function render(segment) {
  title.textContent='Внутренняя сеть · '+(segment.company||segment.name);
  status.textContent=segment.expiresAt===null?'Сеть вашей корпорации':
    `Сеанс открыт · осталось ${Math.ceil((segment.expiresAt-segment.now)/60000)} игровых мин.`;
  const list=document.createElement('ul');
  list.className='network-tree';
  const branches=new Map();
  for(const node of [{id:segment.gateway,name:segment.name},...segment.nodes]) {
    const item=document.createElement('li');
    item.dataset.nodeId=node.id;
    const card=document.createElement('div'), label=document.createElement('b'), kind=document.createElement('small');
    card.className='node';
    label.textContent=node.name;
    kind.textContent=node.id===segment.gateway?'Входной шлюз':types[node.server_type]||node.server_type;
    card.append(label,kind);item.append(card);
    if(node.id===selected) {
      card.classList.add('selected-server');
      const marker=document.createElement('small');marker.textContent='Выбранный сервер';
      card.append(marker);
    }
    if(node.id===segment.storage && segment.raid) renderRaid(card,segment);
    if(node.id===gateway && segment.defense) renderDefense(card,segment);
    if(node.id===gateway && segment.raid) {
      for(const action of ['cancel-action','disconnect']) {
        const leaving=action==='disconnect';
        if(!(leaving?segment.raid.canDisconnect:segment.raid.canCancel)) continue;
        const button=document.createElement('button');
        button.textContent=leaving?'Отключиться':'Отменить действие';
        button.disabled=sending;
        button.onclick=async()=>{
          if(sending) return;
          if(leaving && segment.raid.phase==='transferring' && !confirm('Отключиться и отменить незавершённый вывоз? Данные останутся у цели, резерв на вашем складе освободится.')) return;
          sending=true;button.disabled=true;
          const token=localStorage.getItem('hvdToken');
          try {
            const res=await fetch('/api/v1/wave1/training',{method:'POST',
              headers:{authorization:'Bearer '+token,'content-type':'application/json'},
              body:JSON.stringify({action,version:segment.raid.version}),signal:AbortSignal.timeout(10000)});
            if(!res.ok) throw Error((await res.json()).error?.message||'Команда недоступна');
            if(leaving && token===localStorage.getItem('hvdToken')) location.assign('/#nodes');
          } catch(error) {
            if(token===localStorage.getItem('hvdToken')) feedback.textContent=error.message;
          } finally {sending=false;await refresh();}
        };
        card.append(button);
      }
    }
    branches.set(node.id,item);
  }
  list.append(branches.get(segment.gateway));
  for(const node of segment.nodes) {
    const parent=branches.get(node.parent_node_id);
    let children=parent.querySelector(':scope > ul');
    if(!children) { children=document.createElement('ul');parent.append(children); }
    children.append(branches.get(node.id));
  }
  tree.replaceChildren(list);
  if(selected && !focusedSelection) {
    const item=branches.get(selected);
    if(item) {
      item.scrollIntoView({block:'center'});
      focusedSelection=true;
    } else {
      feedback.textContent='Выбранный сервер больше не входит в эту сеть.';
    }
  }
}

function renderDefense(card,{defense,now}) {
  const results={removed:'Игровой бэкдор удалён.',scanned:'Сканирование завершено. Обнаружено сеансов: '+defense.sessions.length,
    revoked:'Сеанс отозван.',cancelled:'Защитная операция отменена.',unavailable:'Защитная операция завершена без результата.'};
  const operation=defense.operation;
  if(operation && results[operation.outcome]) {
    const result=document.createElement('p');
    result.textContent=results[operation.outcome];card.append(result);
  }
  for(const p of defense.pending) {
    const line=document.createElement('p');
    line.textContent=(p.action==='scan-network'?'Сканирование':p.action==='remove-backdoor'?'Удаление игрового бэкдора':'Отзыв сеанса')+` · осталось ${Math.max(0,Math.ceil((p.due-now)/1000))} с.`;
    card.append(line);
    if(p.cancelId) button('Отменить действие','cancel-defense',p.cancelId);
  }
  function button(label,action,detection=null) {
    const el=document.createElement('button');
    el.textContent=label;
    el.disabled=sending || defense.pending.some(p=>p.action===action && p.detection===detection);
    el.onclick=async()=>{
      if(sending) return;
      sending=true;el.disabled=true;feedback.textContent='';
      const key=['raid-defense',gateway,action,detection].join('/');
      const requestId=sessionStorage.getItem(key)||clientUUID();
      sessionStorage.setItem(key,requestId);
      const token=localStorage.getItem('hvdToken');
      try {
        const res=await fetch('/api/v1/wave1/training',{method:'POST',
          headers:{authorization:'Bearer '+token,'content-type':'application/json'},
          body:JSON.stringify({action,gateway,requestId,...(action==='cancel-defense'?{operation:detection}:{detection})}),signal:AbortSignal.timeout(10000)});
        if(res.ok || res.status<500) sessionStorage.removeItem(key);
        if(!res.ok) throw Error((await res.json()).error?.message||'Команда недоступна');
      } catch(error) {
        if(token===localStorage.getItem('hvdToken')) feedback.textContent=error.message;
      } finally {sending=false;await refresh();}
    };
    card.append(el);
  }
  button('Сканировать свою сеть · 1 действие','scan-network');
  for(const b of defense.backdoors||[]) button('Удалить игровой бэкдор '+b.id.slice(0,8)+' · 2 действия','remove-backdoor',b.id);
  for(const s of defense.sessions) button('Отозвать сеанс '+s.id.slice(0,8)+' · 2 действия','revoke-session',s.id);
}

function renderRaid(card,{raid,storage}) {
  const message=document.createElement('p');
  message.textContent=raid.message+(raid.seconds===null?'':` Осталось ${raid.seconds} с.`);
  card.append(message);
  if(!raid.canAct || !['access','decoded'].includes(raid.phase)) return;
  const decode=raid.phase==='access';
  if(!decode && !raid.limit) {
    const reason=document.createElement('small');
    reason.textContent=raid.protectedTarget?'Действует защита компании.':'Для вывоза нужны данные, свободное место и квота.';
    card.append(reason);
    return;
  }
  const action=document.createElement('button');
  let amount;
  if(!decode) {
    amount=document.createElement('select');
    amount.setAttribute('aria-label','Количество данных для вывоза');
    for(let n=1;n<=raid.limit;n++) amount.add(new Option(String(n),String(n)));
    amount.value=String(Math.min(requested,raid.limit));
    amount.onchange=()=>{requested=Number(amount.value);};
    card.append(amount);
  }
  action.textContent=decode?'Расшифровать хранилище · 1 действие':'Вывезти данные · 1 действие';
  action.disabled=sending;
  action.onclick=async()=>{
    if(sending) return;
    sending=true;
    action.disabled=true;
    const token=localStorage.getItem('hvdToken');
    const payload={action:decode?'decode':'transfer',gateway,storage,version:raid.version};
    if(amount) payload.amount=Number(amount.value);
    feedback.textContent='';
    try {
      const response=await fetch('/api/v1/wave1/training',{method:'POST',
        headers:{authorization:'Bearer '+token,'content-type':'application/json'},
        body:JSON.stringify(payload),signal:AbortSignal.timeout(10000)});
      if(!response.ok) throw Error((await response.json()).error?.message||'Действие недоступно');
    } catch(error) {
      if(token===localStorage.getItem('hvdToken')) feedback.textContent=error.message;
    } finally {sending=false;await refresh();}
  };
  card.append(action);
}

function suspend() {
  revision++;
  clearTimeout(refreshTimer);clearTimeout(expiryTimer);
  clear('Проверяем доступ…');
}

async function refresh() {
  const version=++revision, token=localStorage.getItem('hvdToken'), started=performance.now();
  clearTimeout(refreshTimer);
  if(!token || !gateway) { clear('Доступ к внутренней сети закрыт');return; }
  try {
    const response=await fetch('/api/v1/wave1/gateways/'+encodeURIComponent(gateway)+'/segment',{
      headers:{authorization:'Bearer '+token},cache:'no-store',signal:AbortSignal.timeout(5000)
    });
    const data=await response.json();
    if(revision!==version || token!==localStorage.getItem('hvdToken')) return;
    clearTimeout(expiryTimer);
    if(!response.ok) {
      clear(response.status>=500?'Не удалось обновить сеть':'Доступ к внутренней сети закрыт');
      if(response.status>=500) refreshTimer=setTimeout(refresh,2000);
      return;
    }
    if(data.expiresAt!==null) {
      const left=data.expiresAt-data.now-(performance.now()-started);
      if(left<=0) { clear('Доступ к внутренней сети закрыт');return; }
      expiryTimer=setTimeout(()=>{suspend();void refresh();},left);
    }
    render(data);
  } catch {
    if(revision!==version) return;
    clear('Не удалось обновить сеть');
  }
  refreshTimer=setTimeout(refresh,4000);
}
window.addEventListener('pagehide',suspend);
window.addEventListener('pageshow',refresh);
window.addEventListener('storage',e=>{if(!e.key || e.key==='hvdToken'){suspend();void refresh();}});
document.addEventListener('visibilitychange',()=>{suspend();if(!document.hidden) void refresh();});
