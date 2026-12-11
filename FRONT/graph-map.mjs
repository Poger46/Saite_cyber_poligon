export function targetState(node, corporation, now = Date.now()) {
  if (corporation && node.corporation_id === corporation.id) return 'own';
  if (!corporation) return 'membership';
  if (node.map_internal) return 'discovered';
  if (node.status !== 'AVAILABLE' || (node.available_at && Date.parse(node.available_at) > now)) return 'unavailable';
  const schedule=node.schedule||{}, current=new Date(now);
  if ((schedule.startsAt && current<new Date(schedule.startsAt)) || (schedule.endsAt && current>new Date(schedule.endsAt)) || (Array.isArray(schedule.utcWeekdays)&&schedule.utcWeekdays.length&&!schedule.utcWeekdays.includes(current.getUTCDay()))) return 'unavailable';
  return 'attackable';
}

// Stable, data-only layout. No invented internal nodes or topology edges.
export function graphLayout(nodes) {
  const groups=new Map();
  for(const node of [...nodes].sort((a,b)=>String(a.id).localeCompare(String(b.id)))){
    const key=node.corporation_id||(node.owner_type==='SYSTEM'?'system':node.id);
    if(!groups.has(key))groups.set(key,[]);groups.get(key).push(node);
  }
  const anchors=[...groups].map(([key,group])=>{
    return {key,group,gateway:group.find(n=>n.is_gateway),radius:Math.max(225,Math.sqrt(group.length)*110),x:0,y:0};
  });
  // Row packing preserves distinct territories and a balanced overview aspect ratio.
  const columns=Math.max(1,Math.ceil(Math.sqrt(anchors.length)));
  let rowY=0;
  for(let start=0;start<anchors.length;start+=columns){
    const row=anchors.slice(start,start+columns),radius=Math.max(...row.map(a=>a.radius));let x=0;
    for(const a of row){a.x=x+a.radius;a.y=rowY+radius;x+=a.radius*2+100;}
    rowY+=radius*2+110;
  }
  const placed=new Map();
  for(const anchor of anchors){
    const ordered=anchor.gateway?[anchor.gateway,...anchor.group.filter(n=>n!==anchor.gateway)]:anchor.group;
    ordered.forEach((node,i)=>{
      const angle=ordered.length<=8?(i-1)*Math.PI*2/Math.max(1,ordered.length-1)-Math.PI/2:i*2.39996323;
      const distance=i===0?0:ordered.length<=8?anchor.radius*.7:95*Math.sqrt(i);
      placed.set(node.id,{node,anchor,x:anchor.x+Math.cos(angle)*distance,y:anchor.y+Math.sin(angle)*distance});
    });
  }
  const points=[...placed.values()], dx=70-Math.min(0,...anchors.map(a=>a.x-a.radius)),dy=70-Math.min(0,...anchors.map(a=>a.y-a.radius));
  for(const p of [...points,...anchors]){p.x+=dx;p.y+=dy;}
  return {width:Math.max(600,...anchors.map(a=>a.x+a.radius+70)),height:Math.max(450,...anchors.map(a=>a.y+a.radius+100)),placed,anchors};
}

export function attackRoutes(nodes, targets, corporation) {
  if (!corporation) return {source:null, targets:[]};
  const own=nodes.filter(n=>n.corporation_id===corporation.id&&n.status==='AVAILABLE').sort((a,b)=>String(a.id).localeCompare(String(b.id)));
  const source=own.find(n=>n.is_gateway)||own[0]||null;
  return {source,targets:source?targets.filter(n=>targetState(n,corporation)==='attackable'):[]};
}

export function graphMarkup({nodes,corporation,query,kind,selectedId,zoom,esc,inspector}) {
  const filtered=nodes.filter(node=>{
    const state=targetState(node,corporation);
    const category=node.owner_type==='SYSTEM'?'system':state==='own'?'own':'hostile';
    return (kind==='all'||kind===category||(kind==='gateway'&&node.is_gateway)||(kind==='attackable'&&state==='attackable')) &&
      (!query.trim() || [node.name,node.corporation_name,node.server_type].some(v=>String(v||'').toLowerCase().includes(query.trim().toLowerCase())));
  });
  // Filtering never moves surviving nodes: position against the complete visible graph.
  const {width,height,placed,anchors}=graphLayout(nodes), ids=new Set(filtered.map(n=>n.id));
  const routes=attackRoutes(nodes,filtered,corporation), origin=routes.source&&placed.get(routes.source.id);
  const attackEdges=origin?routes.targets.map(node=>{
    const target=placed.get(node.id);
    return `<path class="graph-attack-route${node.id===selectedId?' selected':''}" data-target="${esc(node.id)}" d="M ${origin.x} ${origin.y} C ${(origin.x+target.x)/2} ${origin.y}, ${(origin.x+target.x)/2} ${target.y}, ${target.x} ${target.y}"/>`;
  }).join(''):'';
  const sourceMarker=origin&&routes.targets.length&&!ids.has(origin.node.id)?`<div class="graph-source-marker" style="left:${origin.x}px;top:${origin.y}px"><b>Ваша корпорация</b><small>Источник направлений атаки</small></div>`:'';
  const edges=filtered.flatMap(node=>{
    const a=placed.get(node.parent_node_id),b=placed.get(node.id);
    return a&&ids.has(a.node.id)?[`<path d="M ${a.x} ${a.y} Q ${a.x} ${b.y} ${b.x} ${b.y}"/>`]:[];
  }).join('');
  const markers=filtered.map(node=>{
    const {x,y}=placed.get(node.id),status=targetState(node,corporation);
    const label={attackable:'Можно атаковать',own:'Ваш сервер',discovered:'Разведанный сервер',membership:'Нужна корпорация',unavailable:'Сейчас недоступен'}[status];
    const category=status==='own'?'own':node.owner_type==='SYSTEM'?'system':'hostile';
    return `<button class="map-node-button ${category} ${status}${node.is_gateway?' gateway':''}${node.id===selectedId?' selected':''}" style="left:${x}px;top:${y}px" data-action="select-node" data-id="${esc(node.id)}" aria-pressed="${node.id===selectedId}" aria-label="${esc(node.name)} — ${label}"><span class="map-dot"></span><span class="map-node-label"><b>${esc(node.name)}</b><small>${label}</small></span></button>${node.is_gateway&&node.has_hidden_segment&&!node.segment_unlocked?`<div class="graph-hidden" style="left:${x+55}px;top:${y+65}px"><b>Скрытая сеть</b><span>Сегмент скрыт до взлома шлюза</span></div>`:''}`;
  }).join('');
  const selected=filtered.find(n=>n.id===selectedId);
  const sectors=anchors.filter(a=>a.group.some(n=>ids.has(n.id))).map(a=>{
    const category=a.key===corporation?.id?'own':a.group[0].owner_type==='SYSTEM'?'system':'hostile';
    const label=category==='own'?'Ваша корпорация':category==='system'?'Системная корпорация':'Другая корпорация';
    return `<div class="graph-sector ${category}" style="left:${a.x-a.radius}px;top:${a.y-a.radius}px;width:${a.radius*2}px;height:${a.radius*2}px"><div class="map-sector-label"><b>${esc(a.group[0].corporation_name||label)}</b><small>${label}</small></div></div>`;
  }).join('');
  const options=[['all','Вся сеть'],['attackable','Доступные для атаки'],['own','Свои'],['gateway','Шлюзы'],['system','Системные'],['hostile','Другие корпорации']].map(([value,label])=>`<option value="${value}"${kind===value?' selected':''}>${label}</option>`).join('');
  return `<div class="map-toolbar"><h2>Карта серверов</h2><label><span>Поиск узла</span><input id="mapSearch" value="${esc(query)}" placeholder="Имя или корпорация"></label><label><span>Фильтр</span><select id="mapKind">${options}</select></label><button class="ghost" data-map-control="fullscreen">На весь экран</button><button class="ghost" data-map-control="back">Активные операции</button></div><p class="graph-instruction">Выберите сервер с меткой «Можно атаковать». Лимиты и доступность проверяются при старте атаки.</p><div class="map-shell"><div class="map-viewport"><div class="map-scroll" tabindex="0" role="region" aria-label="Карта серверов. Используйте стрелки для перемещения."><div class="map-stage" style="width:${width*zoom}px;height:${height*zoom}px"><div class="map-canvas" data-width="${width}" data-height="${height}" style="width:${width}px;height:${height}px;transform:scale(${zoom})"><svg viewBox="0 0 ${width} ${height}" aria-hidden="true">${attackEdges}${edges}</svg>${sectors}${sourceMarker}${markers}</div></div></div>${!filtered.length?'<p class="graph-no-results">Серверы не найдены. Измените поиск или фильтр.</p>':''}<div class="map-controls" aria-label="Масштаб карты"><button data-map-control="out" aria-label="Уменьшить карту">−</button><button data-map-control="in" aria-label="Увеличить карту">+</button><button data-map-control="fit">Вся сеть</button><output class="map-scale">${Math.round(zoom*100)}%</output></div><p class="map-gesture-hint">Удерживайте ЛКМ для перемещения · Пунктир — доступные атаки · ${filtered.length} видимых узлов</p></div>${selected?inspector(selected,corporation):'<aside class="map-inspector empty"><h3>Выберите сервер</h3><p>Нажмите на узел карты, чтобы узнать сложность, награду и доступные действия.</p><div class="map-key"><h4>Условные обозначения</h4><span><i class="legend-own"></i>Ваша корпорация</span><span><i class="legend-system"></i>Системные серверы</span><span><i class="legend-hostile"></i>Другие корпорации</span><span><i class="legend-gateway"></i>Пограничный шлюз</span></div><p>Метка «Можно атаковать» означает доступную цель. Схема чужой сети появляется после разведки. Для рейда откройте сеанс через её шлюз.</p></aside>'}</div>`;
}
