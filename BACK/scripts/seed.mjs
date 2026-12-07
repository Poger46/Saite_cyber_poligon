const base=process.env.BASE_URL||"http://127.0.0.1:8080";const token=process.env.OPERATOR_TOKEN;if(!token)throw new Error("OPERATOR_TOKEN is required");
const seeds=[
  ["Открытый архив","INFORMATION",1,"Набор игровых разведданных"],
  ["Транзакционный шлюз","WALLET",2,"Корпоративные кредиты"],
  ["Закрытое досье","CLASSIFIED",4,"Фрагмент засекреченного игрового досье"],
  ["Склад компонентов","COMPONENTS",2,"Компоненты для улучшений"],
  ["Лаборатория протоколов","RESEARCH",3,"Исследовательский модуль"],
  ["Узел энергосети","INFRASTRUCTURE",3,"Ресурс инфраструктуры"],
  ["Холодное хранилище","ARCHIVE",4,"Редкий архивный артефакт"],
  ["Проект «Мираж»","DECOY",5,"Физическая награда у терминала организатора"]
];
async function request(path,method="GET",body){const response=await fetch(base+path,{method,headers:{"content-type":"application/json","x-operator-token":token},body:body?JSON.stringify(body):undefined});const data=await response.json();if(!response.ok)throw new Error(`${response.status} ${JSON.stringify(data)}`);return data}
const existing=await request("/api/v1/operator/system-nodes");for(const [name,serverType,difficulty,rewardDescription] of seeds){if(existing.some(n=>n.name===name)){console.log("exists",name);continue}await request("/api/v1/operator/system-nodes","POST",{name,serverType,difficulty,rewardDescription,credits:difficulty*250});console.log("created",name)}
