"""Deterministic balance proposal; not the game's runtime or a forecast of player behaviour."""
from decimal import Decimal as D, ROUND_CEILING
from pathlib import Path
import json

ROOT=Path(__file__).resolve().parents[1]
OUT=ROOT/'outputs/economy-mvp-v1'
OUT.mkdir(parents=True,exist_ok=True)
PARAMS={
 'gpu':dict(P=1000,A=400,B=20,K=90,M=6),
 'storage':dict(P=800,A=320,B=15,K=100,M=4),
 'support':dict(P=500,A=200,B=10,K=4,M=2),
}
def ceil(x): return int(D(x).to_integral_value(rounding=ROUND_CEILING))
def factor(levels): return D(1)+D('.25')*len(levels)+D('.15')*sum(l-1 for l in levels)
def purchase(kind, levels): return ceil(PARAMS[kind]['P']*factor(levels))
def upgrade(kind, levels, level):
    k=D(level)*D(level).sqrt()*factor(levels)
    return ceil(PARAMS[kind]['A']*k),ceil(PARAMS[kind]['B']*k)

class Corp:
 def __init__(self):
    self.cash=2500;self.gpus=[1];self.support=[]
    self.stores=[dict(level=1,data=40,mode='accumulate')]
    self.spent_credit=self.spent_data=self.income=self.upkeep=self.produced=self.burned=self.lost=0
    self.actions=0;self.log=[];self.days=[]
 def levels(self,kind):
    return [s['level'] for s in self.stores] if kind=='storage' else self.gpus if kind=='gpu' else self.support
 def total_data(self): return sum(s['data'] for s in self.stores)
 def power(self): return 10+sum(90*l for l in self.gpus)
 def background(self): return 5+10*len(self.stores)+5*len(self.support)
 def hourly_cost(self): return sum(6*l for l in self.gpus)+sum(4*s['level'] for s in self.stores)+sum(2*l for l in self.support)
 def buy(self,kind):
    c=purchase(kind,self.levels(kind));assert self.cash>=c
    self.cash-=c;self.spent_credit+=c;self.actions+=1
    if kind=='storage': self.stores.append(dict(level=1,data=0,mode='accumulate'))
    elif kind=='gpu': self.gpus.append(1)
    else:self.support.append(1)
    self.log.append(dict(event='buy',kind=kind,credits=c,data=0))
 def improve(self,kind,index):
    levels=self.levels(kind);level=levels[index];c,d=upgrade(kind,levels,level)
    assert self.cash>=c and self.total_data()>=d
    self.cash-=c;self.spent_credit+=c;self.spent_data+=d;self.actions+=1
    remaining=d
    for s in sorted(self.stores,key=lambda s:s['data'],reverse=True):
       n=min(s['data'],remaining);s['data']-=n;remaining-=n
    assert remaining==0
    if kind=='storage':self.stores[index]['level']+=1
    elif kind=='gpu':self.gpus[index]+=1
    else:self.support[index]+=1
    self.log.append(dict(event='upgrade',kind=kind,from_level=level,credits=c,data=d))
 def mode(self,new):
    for s in self.stores:
       if s['mode']!=new:self.actions+=1;s['mode']=new
 def hour(self):
    assert self.background()<=self.power()
    for s in self.stores:
       if s['mode']=='accumulate':
          made=min(5,100*s['level']-s['data']);s['data']+=made;self.produced+=made;self.lost+=5-made
       elif s['data']>=5:
          s['data']-=5;self.burned+=5;self.cash+=50;self.income+=50
    cost=self.hourly_cost();assert self.cash>=cost,'Unfunded bill'
    self.cash-=cost;self.upkeep+=cost
    assert self.cash==2500+self.income-self.spent_credit-self.upkeep
    assert self.total_data()==40+self.produced-self.burned-self.spent_data
    assert all(0<=s['data']<=100*s['level'] for s in self.stores)
 def day(self,day,build,accumulate_hours):
    start=(self.cash,self.total_data());old=(self.spent_credit,self.spent_data,self.income,self.upkeep,self.actions)
    start_log=len(self.log)
    for command,kind,index in build:
       self.buy(kind) if command=='buy' else self.improve(kind,index)
    self.mode('accumulate')
    for _ in range(accumulate_hours):self.hour()
    self.mode('monetize')
    for _ in range(24-accumulate_hours):self.hour()
    assert self.actions-old[4]<=20 # even one initial action pool suffices per day's schedule
    result=dict(day=day,start_credits=start[0],start_data=start[1],build=self.log[start_log:],
      accumulate_hours=accumulate_hours,monetize_hours=24-accumulate_hours,
      build_credits=self.spent_credit-old[0],build_data=self.spent_data-old[1],
      income=self.income-old[2],upkeep=self.upkeep-old[3],end_credits=self.cash,end_data=self.total_data(),
      storage_levels=self.levels('storage'),gpu_levels=list(self.gpus),support_levels=list(self.support),
      capacity=sum(100*s['level'] for s in self.stores),hourly_upkeep=self.hourly_cost(),
      power=self.power(),background=self.background(),actions=self.actions-old[4])
    self.days.append(result)

c=Corp()
c.day(1,[('buy','support',None),('buy','storage',None)],12)
c.day(2,[('upgrade','storage',0)],12)
c.day(3,[('buy','storage',None)],13)
c.day(4,[('upgrade','gpu',0)],12)
c.day(5,[('buy','storage',None)],13)
c.day(6,[('upgrade','storage',1)],12)
c.day(7,[('buy','storage',None)],13)
assert c.lost==0

# Check prices, per-unit marginal cost and upkeep on the isolated-level path.
checks=0
for kind in PARAMS:
    prev=(0,0)
    for level in range(1,101):
       costs=upgrade(kind,[level],level)
       assert costs[0]>prev[0] and costs[1]>prev[1]
       assert purchase(kind,[level])<purchase(kind,[level,1])
       assert purchase(kind,[level])<purchase(kind,[level+1])
       prev=costs;checks+=1
result=dict(profile='proposal-v1',parameters=PARAMS,scale_a='.25',scale_b='.15',p='1.5',q='1.5',r='1',s='1',
 start_credits=2500,start_data=40,corporate_sale_price=4,external_sale_price=1,
 corporate_production_hour=5,monetize_consumption_hour=5,monetize_income_hour=50,monetize_threshold=5,
 days=c.days,totals=dict(income=c.income,upkeep=c.upkeep,build_credits=c.spent_credit,build_data=c.spent_data,
 produced=c.produced,burned=c.burned,clipped_production=c.lost,end_credits=c.cash,end_data=c.total_data()),
 validation=dict(price_paths=checks,hourly_scenario_steps=168,status='passed'))
(OUT/'calculations.json').write_text(json.dumps(result,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
names={'gpu':'GPU','storage':'Хранилище','support':'Поддержка Backdoor'}
lines=['# Расчёт экономики MVP — предложение v1','',
'Результат воспроизводимой модели, а не прогон приложения и не прогноз поведения игроков. Правила профиля описаны в [предложении баланса](../../docs/ECONOMY_BALANCE_PROPOSAL.md).', '',
'## Покупка новых серверов','',
'Все имеющиеся серверы данного типа уровня 1; покупка нового уровня 1 не требует данных.','',
'| Тип | Первый | Второй | Третий | Четвёртый | Пятый |','|---|---:|---:|---:|---:|---:|']
for k in PARAMS:lines.append('| '+names[k]+' | '+' | '.join(str(purchase(k,[1]*n)) for n in range(5))+' |')
lines+=['','## Улучшение единственного сервера своего типа','','Цены нельзя переносить на корпорацию с другим количеством/уровнями: F пересчитывается перед каждой командой.','','| Тип | Переход | Кредиты | Данные | Характеристика после | Содержание после, кр/ч |','|---|---|---:|---:|---:|---:|']
for k in PARAMS:
 for l in range(1,5):
    cr,da=upgrade(k,[l],l)
    lines.append(f'| {names[k]} | {l} → {l+1} | {cr} | {da} | {PARAMS[k]["K"]*(l+1)} | {PARAMS[k]["M"]*(l+1)} |')
lines+=['','## Развитие за семь суток','','Время игровое. В начале дня — перечисленные покупки и улучшения, затем все хранилища накапливают данные 12 или 13 часов и монетизируют 12 или 11 часов. Автоматический переключатель не предполагается: игрок переключает каждый узел вручную.','','| День | Строительство, кр + данные | Накопление / монетизация, ч | Доход | Содержание | Кредиты на конец | Данные на конец | Хранилища, уровни |','|---|---|---|---:|---:|---:|---:|---|']
for d in c.days:
    lines.append(f'| {d["day"]} | {d["build_credits"]} + {d["build_data"]} | {d["accumulate_hours"]} / {d["monetize_hours"]} | {d["income"]} | {d["upkeep"]} | {d["end_credits"]} | {d["end_data"]} | '+', '.join(map(str,d['storage_levels']))+' |')
lines+=['','## Итоги','','```json',json.dumps(result['totals'],ensure_ascii=False,indent=2),'```','',
'Проверены сохранение кредитов и данных на каждом часовом шаге, ёмкость, фоновые мощности, оплата всех счетов, число действий и отсутствие потерь производства из-за заполнения. На уровнях 1–100 проверен рост цен улучшения и покупок. Гонки запросов, реальные игроки, боевая эффективность, инфраструктурные сбои и полный серверный планировщик этой моделью не проверены.','']
(OUT/'Расчёты.md').write_text('\n'.join(lines),encoding='utf-8')
print(json.dumps(result,ensure_ascii=False))
