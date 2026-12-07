"""Coupled 90-day game economy experiment. This is not a network attack tool."""
from stress_economy_30d import World
from pathlib import Path
from collections import deque
import random,json,copy,statistics

ROOT=Path(__file__).resolve().parents[1];OUT=ROOT/'outputs/economy-90d';OUT.mkdir(parents=True,exist_ok=True)
class Corp(World):
 def __init__(self,name,interval=12,buffer=20):
  super().__init__(name,interval,auto=True,a='.50',build_data=True)
  self.buffer=buffer;self.links=set();self.known=set();self.combat_actions=0;self.external_spent=0
  self.received=0;self.incident_cash=0;self.incident_data=0;self.grace_until=-1;self.last_shutdown=-1
  self.reserve_power_hours=0;self.resume_events=[];self.last_productive=True
 def tick(self,h):
  self.hour=h;self.actions=min(20,self.actions+4) if h else self.actions
  if h%self.interval==0:self.visit()
  free=self.power()-5;productive=False
  for s in self.stores():
   if not s['online']:continue
   if free<10:self.metrics['unpowered_node_hours']+=1;continue
   free-=10
   if s['configured']:
    if s['mode']=='accumulate' and s['data']>=60:s['mode']='monetize'
    elif s['mode']=='monetize' and s['data']<=10:s['mode']='accumulate'
   if s['mode']=='accumulate':
    q=min(5,100*s['level']-s['data']);s['data']+=q
    self.metrics['produced']+=q;self.metrics['clipped_data']+=5-q;productive|=q>0
   elif s['data']>=5:
    s['data']-=5;self.cash+=50;self.metrics['income']+=50;self.metrics['burned']+=5;productive=True
   else:self.metrics['empty_monetize_hours']+=1
  self.external=min(self.buffer,self.external+10)
  bill=self.cost();self.metrics['billed']+=bill
  if self.cash>=bill and not self.debt:self.cash-=bill;self.metrics['paid']+=bill
  elif bill:
   self.debt+=bill
   for n in self.nodes:n['online']=False
   self.metrics['shutdowns']+=1;self.links.clear();self.last_shutdown=h
   self.events.append(dict(hour=h,event='shutdown',debt=self.debt,cash=self.cash))
   productive=False
  if productive and not self.last_productive:self.resume_events.append(h)
  self.last_productive=productive
  self.metrics['offline_node_hours']+=sum(not n['online'] for n in self.nodes)
  self.metrics['min_cash']=min(self.metrics['min_cash'],self.cash)
 def check(self):
  m=self.metrics
  assert self.cash==2500+m['income']+m['external_income']-m['capex']-m['paid']-self.incident_cash
  assert self.debt==m['billed']-m['paid']
  assert self.data()==40+m['produced']+self.received-m['burned']-m['data_upgrades']-m['stolen']-self.incident_data
  assert self.cash>=0 and self.debt>=0 and 0<=self.actions<=20
  assert self.background()+2*len(self.links)<=self.power()
  assert all(0<=s['data']<=s['level']*100 for s in self.stores())
 def snapshot(self,day):
  x=super().snapshot(day)
  x.update(received=self.received,combat_actions=self.combat_actions,external_spent=self.external_spent,
   incident_cash=self.incident_cash,incident_data=self.incident_data,links=len(self.links),reserve_power_hours=self.reserve_power_hours)
  return x

def experiment(limit=40,attackers=3,seed=1,defense=0.,buffer=20,bankrupt=False,recovery_grace=0,adaptive=False,victim_interval=12,bank_day=30):
 rng=random.Random(seed)
 victim=Corp('victim',victim_interval,buffer);enemies=[Corp('attacker'+str(i),4,buffer) for i in range(attackers)]
 corps=[victim]+enemies;window=deque();events=[];daily=[]
 stats=dict(attempts=0,successes=0,intercepted=0,no_budget=0,no_target=0,quota_blocked=0,grace_blocked=0,
   stolen=0,max_rolling=0,quota_boundaries_checked=0)
 shock=bank_day*24 if bankrupt else None;first_restart=None;stable_restart=None;online_streak=0
 protected=False;peak_debt=0
 for h in range(2160):
  if h==shock:
   victim.incident_cash+=victim.cash;victim.cash=0
   victim.incident_data+=victim.data()
   for s in victim.stores():s['data']=0;s['mode']='accumulate'
   events.append(dict(hour=h,event='synthetic_liquidity_shock',cash_removed=victim.incident_cash,data_removed=victim.incident_data))
  for c in corps:c.tick(h)
  # Backdoors to an unavailable target cannot sustain a connection in this aggregate model.
  target_on=any(s['online'] for s in victim.stores()) and not victim.debt
  if not target_on:
   for a in enemies:a.links.discard('victim')
  if shock is not None and h>=shock:
   peak_debt=max(peak_debt,victim.debt)
   if victim.last_productive:
    if first_restart is None:first_restart=h
    if recovery_grace and not protected:
     victim.grace_until=h+recovery_grace;protected=True
    online_streak+=1
    if online_streak>=24 and stable_restart is None:stable_restart=h-23
   else:online_streak=0
  # Three scheduled waves each day; shuffle participants so caps are shared without permanent priority.
  if h>=48 and h%24 in (6,14,22):
   order=list(enemies);rng.shuffle(order)
   for a in order:
    while window and window[0][0]<=h-24:window.popleft()
    cap=min(limit,20) if adaptive and h<168 else limit
    used=sum(q for _,q in window)
    if h<victim.grace_until:stats['grace_blocked']+=1;continue
    if used>=cap:stats['quota_blocked']+=1;continue
    sources=sorted([s for s in victim.stores() if s['online']],key=lambda s:s['data'],reverse=True)
    recipients=[s for s in a.stores() if s['online']]
    space=sum(100*s['level']-s['data'] for s in recipients)
    q=min(cap-used,sum(s['data'] for s in sources),space)
    if not target_on or q<=0:stats['no_target']+=1;continue
    old_link='victim' in a.links
    scan=0 if 'victim' in a.known else 1
    remain=q;chunks=[]
    for s in sources:
     take=min(remain,s['data'])
     if take:chunks.append((s,take));remain-=take
     if not remain:break
    transfers=sum((take+9)//10 for _,take in chunks)
    # One decrypt per source, transfers <=10 each, breach+installation if no persistent access.
    actions=scan+(0 if old_link else 3)+len(chunks)+transfers
    ext=2*scan+(0 if old_link else 3)
    duration=scan+(0 if old_link else 11)+5*len(chunks)+2*transfers
    # Sessions expire after 30 min: reopen via Backdoor and decrypt again if a burst exceeds it.
    if duration>30:
     extra=(duration-1)//30;actions+=extra;duration+=5*extra
    if duration>60 or a.actions<actions or a.external<ext or a.power()-a.background()<24 or not any(n['online'] and n['kind']=='support' for n in a.nodes):
     stats['no_budget']+=1;continue
    a.use(actions);a.combat_actions+=actions;a.external-=ext;a.external_spent+=ext;a.reserve_power_hours+=24
    a.known.add('victim');stats['attempts']+=1
    if defense and rng.random()<defense and victim.actions>=3 and victim.power()-victim.background()>=5:
     victim.use(3);victim.combat_actions+=3;a.links.discard('victim');stats['intercepted']+=1
     continue
    a.links.add('victim')
    for source,take in chunks:source['data']-=take
    left=q
    for s in recipients:
     take=min(left,100*s['level']-s['data']);s['data']+=take;left-=take
    assert left==0
    victim.metrics['stolen']+=q;a.received+=q;stats['stolen']+=q;stats['successes']+=1
    window.append((h,q));rolling=sum(x[1] for x in window)
    assert rolling<=cap
    stats['max_rolling']=max(stats['max_rolling'],rolling);stats['quota_boundaries_checked']+=1
    if h<168 or shock is not None and shock<=h<shock+240:events.append(dict(hour=h,event='theft',amount=q,attacker=a.name,rolling=rolling))
  for c in corps:c.check()
  assert victim.metrics['stolen']==sum(a.received for a in enemies)
  if (h+1)%24==0:daily.append(victim.snapshot((h+1)//24))
 cfg=dict(limit=limit,attackers=attackers,seed=seed,defense=defense,buffer=buffer,bankrupt=bankrupt,
  recovery_grace=recovery_grace,adaptive=adaptive,victim_interval=victim_interval,bank_day=bank_day)
 return dict(config=cfg,victim=victim.snapshot(90),attackers=[a.snapshot(90) for a in enemies],stats=stats,
  daily=daily,events=events,shock_hour=shock,first_restart=first_restart,stable_restart=stable_restart,peak_debt=peak_debt)

def main():
 runs=[]
 configs=[]
 # Matched no-attack controls for each interval / buffer / shock setting.
 for buffer in (20,120):
  for bankrupt in (False,True):configs.append(dict(limit=0,attackers=0,buffer=buffer,bankrupt=bankrupt))
 configs.append(dict(limit=0,attackers=0,victim_interval=4))
 for limit in (20,40,60):
  for attackers in (1,3):configs.append(dict(limit=limit,attackers=attackers))
  configs += [dict(limit=limit,attackers=3,defense=.5),dict(limit=limit,attackers=3,victim_interval=4),
   dict(limit=limit,attackers=3,bankrupt=True),dict(limit=limit,attackers=3,bankrupt=True,buffer=120),
   dict(limit=limit,attackers=3,bankrupt=True,buffer=120,recovery_grace=24)]
 # Final candidate, including early-shock stress tests.
 for bankrupt in (False,True):configs.append(dict(limit=40,attackers=3,buffer=120,adaptive=True,bankrupt=bankrupt,recovery_grace=24))
 configs.append(dict(limit=40,attackers=3,buffer=120,adaptive=True,bankrupt=True,recovery_grace=24,bank_day=3))
 for cfg in configs:
  for seed in (1,2,3):runs.append(experiment(seed=seed,**cfg))
 (OUT/'results.json').write_text(json.dumps(runs,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
 summary=[]
 for cfg in configs:
  rs=[r for r in runs if all(r['config'][k]==v for k,v in cfg.items()) and all(r['config'][k]==v for k,v in dict(limit=40,attackers=3,defense=0.,buffer=20,bankrupt=False,recovery_grace=0,adaptive=False,victim_interval=12,bank_day=30).items() if k not in cfg)]
  assert len(rs)==3,(cfg,len(rs))
  def span(fn):
   values=[fn(r) for r in rs];return dict(min=min(values),median=statistics.median(values),max=max(values))
  summary.append(dict(config=rs[0]['config']|{'seed':'1..3'},stores=span(lambda r:r['victim']['storages']),cash=span(lambda r:r['victim']['cash']),
   day7_stores=span(lambda r:r['daily'][6]['storages']),day30_stores=span(lambda r:r['daily'][29]['storages']),
   stolen=span(lambda r:r['stats']['stolen']),debt=span(lambda r:r['victim']['debt']),
   shutdowns=span(lambda r:r['victim']['metrics']['shutdowns']),peak_debt=span(lambda r:r['peak_debt']),
   restart_hours=[None if r['stable_restart'] is None else r['stable_restart']-r['shock_hour'] for r in rs] if rs[0]['shock_hour'] is not None else [],
   attack_actions=span(lambda r:sum(a['combat_actions'] for a in r['attackers'])),ext_spent=span(lambda r:sum(a['external_spent'] for a in r['attackers'])),
   max_rolling=max(r['stats']['max_rolling'] for r in rs),attempts=span(lambda r:r['stats']['attempts']),intercepted=span(lambda r:r['stats']['intercepted'])))
 (OUT/'summary.json').write_text(json.dumps(summary,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
 print(json.dumps(dict(runs=len(runs),configs=len(configs),steps=len(runs)*2160,summary=summary),ensure_ascii=False))
if __name__=='__main__':main()
