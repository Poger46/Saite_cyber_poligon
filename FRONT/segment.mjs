const gateway=new URLSearchParams(location.search).get('gateway');
const tree=document.querySelector('#segmentTree');
const title=document.querySelector('#segmentTitle');
const status=document.querySelector('#segmentStatus');
const types={INFRASTRUCTURE:'Инфраструктура',INFORMATION:'Хранилище'};
let revision=0, refreshTimer, expiryTimer;

function clear(message) {
  title.textContent='Внутренняя сеть';
  tree.replaceChildren();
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
