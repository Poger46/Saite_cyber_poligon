"""Focused economic fixtures for theft of upgrade savings, using accepted r5 prices."""
from pathlib import Path
from decimal import Decimal as D, ROUND_CEILING
from collections import deque
import json

ROOT=Path(__file__).resolve().parents[1];OUT=ROOT/'outputs/accumulated-data-theft';OUT.mkdir(parents=True,exist_ok=True)
cfg=json.loads((ROOT/'config/mvp-economy-r5.json').read_text(encoding='utf-8'))
ceil=lambda x:int(D(x).to_integral_value(rounding=ROUND_CEILING))
gpu=cfg['servers']['gpu'];storage=cfg['servers']['storage']
f=D(1)+D(str(cfg['formula']['a']))+D(str(cfg['formula']['b'])) # only GPU is L2
upgrade_credits=ceil(gpu['A']*D(2)*D(2).sqrt()*f)
upgrade_data=ceil(gpu['B']*D(2)*D(2).sqrt()*f)
storage_upgrade_credits=ceil(storage['A']*D('1.5'))
storage_upgrade_data=ceil(storage['B']*D('1.5'))
assert (upgrade_credits,upgrade_data,storage_upgrade_credits,storage_upgrade_data)==(1867,94,480,23)

def project(cap=40,login=12,mitigation='none',attack='minimal',horizon=336):
 # Midgame corporation, age >=168h: GPU L2, one L1 storage, 94 savings and 10k cash.
 stock=94;cash=10000;capacity=100;level=1;produced=clipped=stolen=upkeep=spent=materials=0
 window=deque();events=[];complete=None;storage_changed=False
 attackers=[dict(data=0,cash=0,actions=0) for _ in range(3)]
 for h in range(horizon+1):
  if h:
   made=min(5,capacity-stock);stock+=made;produced+=made;clipped+=5-made
   bill=12+4*level;cash-=bill;upkeep+=bill
   assert cash>=0,'Fixture ends before insolvency; extend with full billing model for longer horizons'
  if h==horizon:break # right endpoint: settle elapsed time, no new visit/attack
  while window and window[0][0]<=h-24:window.popleft()
  if h%login==0:
   # Worst-case ordering: a known-access transfer completes just before the owner's purchase.
   if attack!='none':
    remaining=cap-sum(q for _,q in window)
    desired=max(0,stock-(upgrade_data-1)) if attack=='minimal' else remaining if attack=='full_available' else cap//2
    take=min(stock,remaining,desired)
    if take:
     who=(h//login)%3;a=attackers[who]
     assert take<=100-a['data']
     stock-=take;stolen+=take;a['data']+=take;window.append((h,take))
     transfers=(take+9)//10
     a['actions']+=1+transfers # decrypt and transfer chunks, persistent access is a precondition
     assert 1+transfers+1<=20
     # Explicit system sale, not a reward for the theft itself; prevents unlimited loot storage.
     a['data']-=take;a['cash']+=4*take;a['actions']+=1
     events.append(dict(hour=h,kind='theft',quantity=take,rolling=sum(q for _,q in window),receiver=who))
    assert sum(q for _,q in window)<=cap
   if stock>=upgrade_data and cash>=upgrade_credits:
    stock-=upgrade_data;cash-=upgrade_credits;spent+=upgrade_credits;materials+=upgrade_data;complete=h
    events.append(dict(hour=h,kind='gpu_upgrade'));break
   if mitigation=='expand_storage' and not storage_changed and stock>=storage_upgrade_data and cash>=storage_upgrade_credits:
    stock-=storage_upgrade_data;cash-=storage_upgrade_credits;materials+=storage_upgrade_data;spent+=storage_upgrade_credits
    level=2;capacity=200;storage_changed=True;events.append(dict(hour=h,kind='storage_upgrade'))
  assert 0<=stock<=capacity
  assert stock==94+produced-stolen-materials
  assert cash==10000-upkeep-spent
 assert stock==94+produced-stolen-materials
 assert cash==10000-upkeep-spent
 assert sum(a['cash'] for a in attackers)==4*stolen
 return dict(cap=cap,login=login,attack=attack,mitigation=mitigation,horizon_hours=horizon,
  completed_hour=complete,remaining_stock=stock,remaining_cash=cash,capacity=capacity,stolen=stolen,
  produced=produced,clipped=clipped,upkeep=upkeep,investment=spent,materials=materials,
  attackers=attackers,events=events)

def one_time_replenishment(quantity,producers=1):
 return dict(stolen=quantity,producers=producers,hours=ceil(D(quantity)/(5*producers)))

def auto_cycle(theft=0,horizon=24):
 stock=60-theft;cash=0;made=burned=0;phase='monetize'
 for h in range(horizon):
  if phase=='monetize' and stock<=10:phase='accumulate'
  elif phase=='accumulate' and stock>=60:phase='monetize'
  if phase=='accumulate':stock+=5;made+=5
  else:
   assert stock>=5;stock-=5;burned+=5;cash+=50
  assert stock==60-theft+made-burned
 return dict(initial_stock=60,theft=theft,hours=horizon,final_stock=stock,gross_income=cash,produced=made,monetized=burned)

projects=[project(cap=0,attack='none')]
for cap in (20,40,60):
 for mitigation in ('none','expand_storage'):
  projects.append(project(cap=cap,mitigation=mitigation))
 for login in (4,6):projects.append(project(cap=cap,login=login))
 for mitigation in ('none','expand_storage'):projects.append(project(cap=cap,attack='fixed_half',mitigation=mitigation))
 for mitigation in ('none','expand_storage'):projects.append(project(cap=cap,attack='full_available',mitigation=mitigation))
result=dict(profile=cfg['profile_id'],fixture=dict(age_hours_min=168,initial_cash=10000,initial_stock=94,
 gpu_level=2,storage_level=1,upgrade_credits=upgrade_credits,upgrade_data=upgrade_data,
 storage_upgrade_credits=storage_upgrade_credits,storage_upgrade_data=storage_upgrade_data,
 note='Successful transfers just before known login times; no defence. This is a timing stress case, not a forecast.'),
 projects=projects,replenishment=[one_time_replenishment(q,n) for n in (1,2,4) for q in (20,40,60)],
 auto=[auto_cycle(q,h) for h in (24,168) for q in (0,20,40,60)])
assert projects[0]['completed_hour']==0
assert next(p for p in projects if p['cap']==40 and p['mitigation']=='none' and p['attack']=='minimal' and p['login']==12)['completed_hour'] is None
assert all(p['completed_hour'] is not None for p in projects if p['mitigation']=='expand_storage')
(OUT/'results.json').write_text(json.dumps(result,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
print(json.dumps(dict(fixture=result['fixture'],projects=[{k:p[k] for k in ['cap','login','attack','mitigation','completed_hour','stolen','upkeep','clipped','remaining_cash']} for p in projects],auto=result['auto']),ensure_ascii=False))
