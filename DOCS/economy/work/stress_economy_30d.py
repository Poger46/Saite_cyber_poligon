"""30-day economic scenarios. Independent deterministic model, not game runtime."""
from pathlib import Path
from decimal import Decimal as D, ROUND_CEILING
import json,copy
ROOT=Path(__file__).resolve().parents[1]; OUT=ROOT/'outputs/economy-30d';OUT.mkdir(parents=True,exist_ok=True)
P={'gpu':1000,'storage':800,'support':500};A={'gpu':400,'storage':320};B={'gpu':20,'storage':15}
M={'gpu':6,'storage':4,'support':2}
def ceil(x):return int(D(x).to_integral_value(rounding=ROUND_CEILING))
class World:
 def __init__(self,name,interval=12,theft=False,absence=False,grace=0,auto=False,a='.25',build_data=False,absence_start=240,expand=True):
  self.name=name;self.interval=interval;self.theft=theft;self.absence=absence;self.grace=grace;self.auto=auto;self.a=D(a)
  self.build_data=build_data;self.absence_start=absence_start;self.expand=expand
  self.cash=2500;self.external=10;self.actions=20;self.debt=0;self.unpaid_at=None
  self.nodes=[];self.add('gpu');self.add('storage',40)
  self.hour=0;self.history=[];self.events=[];self.daily=[]
  self.metrics=dict(income=0,external_income=0,capex=0,paid=0,billed=0,produced=0,burned=0,data_upgrades=0,stolen=0,
   clipped_data=0,unpowered_node_hours=0,empty_monetize_hours=0,action_blocked_switches=0,actions_used=0,
   shutdowns=0,offline_node_hours=0,visits=0,min_cash=2500)
  self.buy('support');self.recovery_at=None;self.shut_after_shock=False
 def add(self,k,data=0):
  self.nodes.append(dict(kind=k,level=1,data=data,mode='accumulate',online=True,last=-1,configured=not self.auto))
 def levels(self,k):return [n['level'] for n in self.nodes if n['kind']==k]
 def factor(self,k):
  ls=self.levels(k);return 1+self.a*len(ls)+D('.15')*sum(l-1 for l in ls)
 def price(self,k):return ceil(P[k]*self.factor(k))
 def data_price(self,k):return ceil((10 if k=='support' else 20)*self.factor(k)) if self.build_data else 0
 def spend_data(self,amount):
  assert self.available_data()>=amount
  self.metrics['data_upgrades']+=amount
  for s in sorted(self.stores(),key=lambda x:x['data'],reverse=True):
   if not s['online']:continue
   take=min(amount,s['data']);s['data']-=take;amount-=take
  assert not amount
 def fee(self,n):return M[n['kind']]*n['level']
 def cost(self):return sum(self.fee(n) for n in self.nodes if n['online'])
 def power(self):return 10+sum(90*n['level'] for n in self.nodes if n['kind']=='gpu' and n['online'])
 def background(self):return 5+sum((10 if n['kind']=='storage' else 5) for n in self.nodes if n['online'] and n['kind']!='gpu')
 def stores(self):return [n for n in self.nodes if n['kind']=='storage']
 def data(self):return sum(n['data'] for n in self.stores())
 def available_data(self):return sum(n['data'] for n in self.stores() if n['online'])
 def use(self,count=1):
  assert self.actions>=count;self.actions-=count;self.metrics['actions_used']+=count
 def buy(self,k):
  price=self.price(k);assert self.cash>=price and self.actions
  material=self.data_price(k);self.spend_data(material)
  self.cash-=price;self.metrics['capex']+=price;self.use();self.add(k)
  self.events.append(dict(hour=self.hour,event='buy',kind=k,price=price,data=material))
 def gpu_option(self):
  opts=[(self.price('gpu'),self.data_price('gpu'),None)]
  for i,n in enumerate(self.nodes):
   if n['kind']=='gpu' and n['online']:
    z=D(n['level'])*D(n['level']).sqrt()*self.factor('gpu')
    cr,da=ceil(400*z),ceil(20*z)
    if self.available_data()>=da:opts.append((cr,da,i))
  # Include the 4-credit sale opportunity cost of upgrade data in the choice.
  return min(opts,key=lambda x:(x[0]+4*x[1],x[0]))
 def improve_gpu(self,opt):
  cr,da,i=opt
  if i is None:self.buy('gpu');return
  assert self.cash>=cr and self.available_data()>=da
  self.cash-=cr;self.metrics['capex']+=cr;self.metrics['data_upgrades']+=da;self.use()
  left=da
  for s in sorted(self.stores(),key=lambda x:x['data'],reverse=True):
   if not s['online']:continue
   take=min(left,s['data']);s['data']-=take;left-=take
  assert not left;self.nodes[i]['level']+=1
  self.events.append(dict(hour=self.hour,event='upgrade_gpu',price=cr,data=da))
 def visit(self):
  self.metrics['visits']+=1
  if self.external and self.actions:
   self.use();self.cash+=self.external;self.metrics['external_income']+=self.external;self.external=0
  if self.debt:
   pay=min(self.cash,self.debt);self.cash-=pay;self.debt-=pay;self.metrics['paid']+=pay
   if self.debt:return
   self.unpaid_at=None
  # Restart gradually: preserve cash for one full interval until next login.
  off=[n for n in self.nodes if not n['online']]
  for n in sorted(off,key=lambda n:({'gpu':0,'storage':1,'support':2}[n['kind']],n['level'])):
   if not self.actions:break
   # Never restart an expense-only support node before an income-producing pair.
   if n['kind']=='support' and not any(s['online'] for s in self.stores()):continue
   newcost=self.cost()+self.fee(n)
   # GPU alone must not spend the money needed to bring a storage online as well.
   reserve_cost=newcost+(4 if n['kind']=='gpu' and not any(s['online'] for s in self.stores()) else 0)
   if self.cash < reserve_cost*self.interval:continue
   if n['kind']!='gpu' and self.power()-self.background() < (10 if n['kind']=='storage' else 5):continue
   n['online']=True;self.use()
  # Oldest visited node first: do not permanently starve later servers.
  for s in sorted(self.stores(),key=lambda s:s['last']):
   if not s['online']:continue
   if self.auto:
    if not s['configured'] and self.actions>2:self.use();s['configured']=True;s['last']=self.hour
    continue
   target='monetize' if s['data']>=5*self.interval else 'accumulate'
   if target!=s['mode']:
    if self.actions<=2:self.metrics['action_blocked_switches']+=1;continue
    self.use();s['mode']=target;s['last']=self.hour
  # Do not expand until owned equipment has been brought back online.
  if any(not n['online'] for n in self.nodes) or not self.expand:return
  for _ in range(100):
   cp=self.price('storage');need_gpu=self.power()-self.background()-10<42
   opt=self.gpu_option() if need_gpu else (0,0,None)
   extra_fee=4+(6 if need_gpu else 0)
   required_actions=1+int(need_gpu)+int(self.auto)
   if self.actions<required_actions+2 or self.cash<cp+opt[0]+24*(self.cost()+extra_fee):break
   if self.available_data()<self.data_price('storage')+opt[1]:break
   if need_gpu:self.improve_gpu(opt)
   self.buy('storage')
   if self.auto:self.use();self.nodes[-1]['configured']=True
 def step(self,h):
  self.hour=h;self.actions=min(20,self.actions+4) if h else self.actions
  if h==self.absence_start-6 and self.theft:
   # Aggregate legal daily loss across completed transfers, not one oversized transfer.
   take=min(20,self.data());left=take
   for target in sorted(self.stores(),key=lambda s:s['data'],reverse=True):
    q=min(left,target['data']);target['data']-=q;left-=q
   assert not left;self.metrics['stolen']+=take
   self.events.append(dict(hour=h,event='theft',amount=take))
  absent=self.absence and self.absence_start<=h<self.absence_start+120
  if h%self.interval==0 and not absent:self.visit()
  free=self.power()-5;changed_production=False
  for s in self.stores():
   if not s['online']:continue
   if free<10:self.metrics['unpowered_node_hours']+=1;continue
   free-=10
   if self.auto and s['configured']:
    if s['mode']=='accumulate' and s['data']>=60:s['mode']='monetize'
    elif s['mode']=='monetize' and s['data']<=10:s['mode']='accumulate'
   if s['mode']=='accumulate':
    qty=min(5,100*s['level']-s['data']);s['data']+=qty
    self.metrics['produced']+=qty;self.metrics['clipped_data']+=5-qty;changed_production|=qty>0
   elif s['data']>=5:
    s['data']-=5;self.cash+=50;self.metrics['income']+=50;self.metrics['burned']+=5;changed_production=True
   else:self.metrics['empty_monetize_hours']+=1
  self.external=min(20,self.external+10)
  bill=self.cost();self.metrics['billed']+=bill
  if self.cash>=bill and not self.debt:self.cash-=bill;self.metrics['paid']+=bill
  elif bill:
   self.debt+=bill
   if self.unpaid_at is None:self.unpaid_at=h
   if h-self.unpaid_at>=self.grace:
    for n in self.nodes:n['online']=False
    self.metrics['shutdowns']+=1
    self.events.append(dict(hour=h+1,event='shutdown',debt=self.debt,cash=self.cash))
    if h>=self.absence_start:self.shut_after_shock=True
  if h>=self.absence_start+120 and self.shut_after_shock and changed_production and self.recovery_at is None:self.recovery_at=h
  self.metrics['offline_node_hours']+=sum(not n['online'] for n in self.nodes)
  self.metrics['min_cash']=min(self.metrics['min_cash'],self.cash)
  assert self.cash>=0 and self.debt>=0
  assert self.cash==2500+self.metrics['income']+self.metrics['external_income']-self.metrics['capex']-self.metrics['paid']
  assert self.debt==self.metrics['billed']-self.metrics['paid']
  assert self.data()==40+self.metrics['produced']-self.metrics['burned']-self.metrics['data_upgrades']-self.metrics['stolen']
  assert all(0<=s['data']<=s['level']*100 for s in self.stores())
  assert 0<=self.actions<=20
  assert self.background()<=self.power()
  if (h+1)%24==0:self.daily.append(self.snapshot((h+1)//24))
 def snapshot(self,day):
  return dict(day=day,cash=self.cash,debt=self.debt,data=self.data(),storages=len(self.stores()),
   gpu_levels=self.levels('gpu'),online=sum(n['online'] for n in self.nodes),nodes=len(self.nodes),
   hourly_bill=self.cost(),full_hourly_bill=sum(self.fee(n) for n in self.nodes),
   power=self.power(),background=self.background(),metrics=copy.deepcopy(self.metrics))
 def run(self):
  for h in range(720):self.step(h)
  return dict(name=self.name,interval=self.interval,theft=self.theft,absence=self.absence,grace=self.grace,auto=self.auto,
   a=str(self.a),build_data=self.build_data,absence_start=self.absence_start,expand=self.expand,final=self.snapshot(30),daily=self.daily,events=self.events,recovery_hour=self.recovery_at)

def main():
 scenarios=[('active',4,False,False),('twice',12,False,False),('theft_absence',12,True,True),
  ('theft_only',12,True,False),('absence_only',12,False,True)]
 results=[]
 for profile,grace,auto,a,build_data in [('v1',0,False,'.25',False),('legacy_debt',24,False,'.25',False),
  ('auto_only',0,True,'.25',False),('auto_slow_growth',0,True,'.50',False),('candidate_v2',0,True,'.50',True)]:
  for name,interval,theft,absence in scenarios:
   results.append(dict(profile=profile,**World(name,interval,theft,absence,grace,auto,a,build_data).run()))
 for profile,grace,auto,a,bd in [('v1',0,False,'.25',False),('legacy_debt',24,False,'.25',False),('candidate_v2',0,True,'.50',True)]:
  for name,start,theft in [('early_absence',48,False),('early_theft_absence',48,True),('late_accumulation_absence',252,True)]:
   results.append(dict(profile=profile,**World(name,12,theft,True,grace,auto,a,bd,start).run()))
 # Fixed-asset controls: no reinvestment, so cash differences cannot be confused with asset differences.
 for profile,auto in [('fixed_v1',False),('fixed_auto',True)]:
  for name,interval,theft,absence in scenarios[:3]:
   w=World(name,interval,theft,absence,0,auto,expand=False);w.buy('storage')
   results.append(dict(profile=profile,**w.run()))
 fixed=next(r for r in results if r['profile']=='fixed_v1' and r['name']=='twice')
 assert fixed['final']['metrics']['income']==36000
 assert fixed['final']['metrics']['paid']==11520
 assert fixed['final']['cash']==26670
 assert all(r['final']['metrics']['stolen']==20 for r in results if r['theft'])
 (OUT/'results.json').write_text(json.dumps(results,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
 summary=[]
 for r in results:
  f=r['final'];m=f['metrics']
  summary.append(dict(profile=r['profile'],scenario=r['name'],cash=f['cash'],debt=f['debt'],data=f['data'],
  stores=f['storages'],gpus=f['gpu_levels'],online=f['online'],nodes=f['nodes'],income=m['income'],external=m['external_income'],
  upkeep=m['paid'],capex=m['capex'],clipped=m['clipped_data'],empty=m['empty_monetize_hours'],
  action_blocked=m['action_blocked_switches'],shutdowns=m['shutdowns'],stolen=m['stolen'],recovery=r['recovery_hour']))
 (OUT/'summary.json').write_text(json.dumps(summary,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
 print(json.dumps(summary,ensure_ascii=False))

if __name__ == "__main__":
 main()
