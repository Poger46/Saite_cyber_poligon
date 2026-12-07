const field=id=>document.getElementById(id);
let companies=[];
async function api(data) {
  const response=await fetch('/api/v1/operator/wave1/leadership',{
    method:data?'POST':'GET',cache:'no-store',
    headers:{'X-Operator-Token':field('operator').value,'Content-Type':'application/json'},
    body:data?JSON.stringify(data):undefined
  });
  if(response.status===403 && !response.headers.get('content-type')?.includes('application/json'))
    throw new Error('Прокси закрыл внешний доступ. Откройте страницу через административное подключение к серверу.');
  const result=await response.json();
  if(!response.ok) throw new Error(result.error?.message||'Не удалось выполнить запрос');
  return result;
}
function renderMembers() {
  const company=companies.find(c=>c.corporationId===field('company').value);
  field('member').replaceChildren(...(company?.members||[]).map(m=>new Option(m.name,m.playerId)));
  field('role').value='';
}
async function loadCompanies() {
  field('appointment').hidden=true;
  companies=await api();
  field('company').replaceChildren(...companies.map(c=>new Option(c.name,c.corporationId)));
  renderMembers();
  field('appointment').hidden=!companies.length;
  return companies.length?'Выберите участника и должность.':'Компаний, ожидающих назначения, нет.';
}
field('company').onchange=renderMembers;
field('operator').oninput=()=>{field('appointment').hidden=true;field('status').textContent='';};
async function submit(event,run) {
  event.preventDefault();
  const buttons=document.querySelectorAll('button');
  buttons.forEach(b=>b.disabled=true);
  try {field('status').textContent=await run();}
  catch(error) {field('status').textContent=error.message;}
  finally {buttons.forEach(b=>b.disabled=false);}
}
field('access').onsubmit=e=>submit(e,loadCompanies);
field('appointment').onsubmit=e=>submit(e,async()=>{
  const name=field('member').selectedOptions[0].text, role=field('role').selectedOptions[0].text;
  await api({corporationId:field('company').value,playerId:field('member').value,role:field('role').value});
  return name+' — '+role+'. '+await loadCompanies();
});
