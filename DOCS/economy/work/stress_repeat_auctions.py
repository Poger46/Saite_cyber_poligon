"""90 game days: simultaneous bids and per-sale recovery rights. Local simulation."""
from collections import Counter
from pathlib import Path
import json
import random

from stress_auctions_90d import Firm, BUYERS, SELLERS, HOURS, ROOT
from stress_economy_90d import Corp


class Player(Firm):
    def __init__(self, name, threshold):
        super().__init__(name)
        if name == 'R':
            self.cash -= 20000  # all nine begin with the same operating endowment
        self.threshold = threshold
        self.rights = {}
        self.fund = 0
        self.reserve = {}
        self.grants = []

    def visit(self):
        if self.locked or self.hour < self.back:
            return
        # Same gateway sale as World.visit, before the decision to buy a kit.
        if self.external and self.actions:
            self.use()
            self.cash += self.external
            self.metrics['external_income'] += self.external
            self.external = 0
        if not self.nodes and not self.debt and self.cash >= self.threshold:
            for sale, used in self.rights.items():
                if used is None:
                    self.cash -= 1800
                    self.metrics['capex'] += 1800
                    self.add('gpu')
                    self.add('storage')
                    self.rights[sale] = self.hour
                    break
        Corp.visit(self)


def bid(firms, lot, name, amount):
    buyer = firms[name]
    key = lot['id']
    if amount < (lot['price']+1 if lot['leader'] else lot['floor']):
        return False
    old = buyer.reserve.get(key, 0)
    if buyer.debt or amount-old > buyer.cash:
        return False
    if lot['leader'] and lot['leader'] != name:
        former = firms[lot['leader']]
        former.cash += former.reserve.pop(key)
    buyer.cash -= amount-old
    buyer.reserve[key] = amount
    lot.update(leader=name, price=amount)
    return True


def run(scenario, seed, n=3, premium=False, deep=False, second='sale', gap='fixed',
        threshold=1920, reward=0):
    rng=random.Random(seed)
    firms={k:Player(k,threshold) for k in BUYERS+SELLERS}
    active={}
    episodes=[]
    natural=[]
    daily=[]
    peaks=Counter()
    raised=released=theft=0
    for h in range(HOURS):
        for name,f in firms.items():
            earlier=active.get(name)
            first=name in SELLERS and h==19*24
            again=False
            if name in SELLERS and earlier and earlier['seq']==1 and earlier['stable'] is not None:
                date=(54 if gap=='fixed' else 82)*24 if gap!='soon' else earlier['stable']+36
                again=second!='none' and h==date
            if first or again:
                assert f.nodes and f.last_productive and not f.debt
                f.sunk+=f.cash
                f.cash=0
                # Set production to accumulate for the bill hour to isolate the shock.
                for s in f.stores():
                    s.update(configured=False,mode='accumulate')
                claim='repay' if again and second=='repay' else 'silent'
                f.back=h+(120 if claim=='repay' else 216)
                case=dict(id=f'{name}-{1 if first else 2}',name=name,seq=1 if first else 2,
                          start=h,state='waiting',deadline=h+168,strategy=claim,stable=None,
                          streak=0,leader=None,price=0,kit=None,immunity=False)
                active[name]=case
                episodes.append(case)
        for c in active.values():
            f=firms[c['name']]
            if c['state']=='waiting' and f.back==h and h<c['deadline']:
                c.update(state='repaying',deadline=h+48)
            if c['state'] in ('waiting','repaying') and h==c['deadline'] and f.debt:
                assert f.nodes and not any(node['online'] for node in f.nodes)
                c.update(state='lot',opened=h,closes=h+24,floor=f.debt,
                         value=sum({'gpu':1000,'storage':800,'support':500}[node['kind']]*node['level']
                                   for node in f.nodes)+4*f.data())
                f.locked=True
        if h==26*24:
            for i,b in enumerate(BUYERS[:n]):
                injection=180000 if deep and i==0 else 60000
                firms[b].cash+=injection
                firms[b].fund+=injection
        lots=[c for c in active.values() if c['state']=='lot']
        rng.shuffle(lots)
        for c in lots:
            if h-c['opened'] not in (2,12,23):
                continue
            candidates=BUYERS[:n]
            if c['seq']==2 and second in ('alone','empty'):
                candidates=candidates[:1 if second=='alone' else 0]
            rng.shuffle(candidates)
            # Proxy offers, constrained by free cash plus own reserve on this lot.
            offers=[]
            for b in candidates:
                f=firms[b]
                cap=int(c['value']*(0.95 if premium and b=='R' else .60))
                avail=f.cash+f.reserve.get(c['id'],0)
                if not f.debt and min(cap,avail)>=c['floor']:
                    offers.append((min(cap,avail),b))
            offers.sort(key=lambda t:(t[0],t[1]==c['leader']),reverse=True)
            if offers:
                budget,b=offers[0]
                price=min(budget,max(c['floor'],offers[1][0]+1)) if len(offers)>1 else c['floor']
                if b!=c['leader'] and c['leader']:
                    price=max(price,c['price']+1)
                if price<=budget and (not c['leader'] or price>c['price']):
                    old=c['leader']
                    if bid(firms,c,b,price):
                        raised+=bool(old==b)
                        released+=bool(old and old!=b)
        for c in lots:
            if h!=c['closes']:
                continue
            seller=firms[c['name']]
            seller.locked=False
            if not c['leader']:
                c['state']='no_bids'
                continue
            buyer=firms[c['leader']]
            assert buyer.reserve.pop(c['id'])==c['price']>=seller.debt==c['floor']
            seller.cash+=c['price']-seller.debt
            seller.metrics['paid']+=seller.debt
            seller.debt=0
            c['sold_gpu']=seller.installed('gpu')
            buyer.nodes.extend(seller.nodes)
            seller.nodes=[]
            assert c['id'] not in seller.rights
            seller.rights[c['id']]=None
            c['state']='sold'
        for name,f in firms.items():
            if reward and h%24==6 and f.last_productive and h>=f.back and not f.debt and not f.locked and f.actions>=3:
                f.use(3)
                f.cash+=reward
                f.extras+=reward
            before=f.metrics['shutdowns']
            f.tick(h)
            c=active.get(name)
            if f.metrics['shutdowns']>before and (not c or c['start']!=h):
                natural.append([name,h,f.debt])
                if c:
                    c['kit']=f.rights.get(c['id'])
                seq=c['seq']+1 if c else 1
                c=dict(id=f'{name}-natural-{h}',name=name,seq=seq,start=h,deadline=h+168,
                       state='waiting',strategy='active',stable=None,streak=0,leader=None,
                       price=0,kit=None,immunity=False)
                episodes.append(c)
                active[name]=c
                f.back=h+12-h%12
            if c:
                if h==c['start']:
                    assert f.debt>0
                    c['initial_debt']=f.debt
                if not f.debt and c['state'] in ('waiting','repaying'):
                    c['state']='paid'
                if f.last_productive and not f.debt:
                    if not f.used_immunity:
                        f.used_immunity=True
                        f.immune_until=h+24
                        f.grants.append(h)
                        c['immunity']=True
                    c['streak']+=1
                    if c['streak']==24 and c['stable'] is None:
                        c['stable']=h-23
                else:
                    c['streak']=0
                c['kit']=f.rights.get(c['id'])
        if h>=48 and h%6==4 and (h>=168 or h%24<12):
            attacker=firms[BUYERS[(h//6)%3]]
            target=firms[SELLERS[(h//24)%6]]
            dst=next((x for x in attacker.stores() if x['online'] and x['data']<100*x['level']),None)
            src=max((x for x in target.stores() if x['online']),key=lambda x:x['data'],default=None)
            if dst and src and not target.locked and h>=target.immune_until and attacker.actions>=3 and attacker.power()-attacker.background()>=24 and any(n['kind']=='support' and n['online'] for n in attacker.nodes):
                q=min(10,src['data'],100*dst['level']-dst['data'])
                if q:
                    dst['data']+=q
                    src['data']-=q
                    attacker.use(3)
                    theft+=q
        cash=sum(f.cash+sum(f.reserve.values()) for f in firms.values())
        assert cash==sum(2500+f.fund+f.metrics['income']+f.metrics['external_income']+f.extras-
                         f.metrics['paid']-f.metrics['capex']-f.sunk for f in firms.values())
        assert sum(f.data() for f in firms.values())==sum(40+f.metrics['produced']-f.metrics['burned']-f.metrics['data_upgrades'] for f in firms.values())
        for f in firms.values():
            assert f.cash>=0 and f.debt==f.metrics['billed']-f.metrics['paid'] and len(f.grants)<=1
            peaks[f.name]=max(peaks[f.name],len(f.reserve))
        assert sum(len(f.reserve) for f in firms.values())==sum(c['state']=='lot' and bool(c['leader']) for c in active.values())
        if h%24==23:
            total=sum(f.installed('gpu') for f in firms.values())
            daily.append({n:round(100*f.installed('gpu')/total,2) for n,f in firms.items()})
    for c in episodes:
        if c['seq']==2:
            assert not c['immunity']
        if c['kit'] is not None:
            assert c['state']=='sold' and c['closes']<=c['kit']
    return dict(scenario=scenario,seed=seed,params=dict(n=n,premium=premium,deep=deep,second=second,
                gap=gap,threshold=threshold,reward=reward),episodes=episodes,daily=daily,
                natural_defaults=natural,peak_simultaneous=dict(peaks),raises=raised,
                outbids=released,theft=theft,
                final={n:dict(cash=f.cash,debt=f.debt,rights=f.rights,windows=f.grants) for n,f in firms.items()})


if __name__=='__main__':
    configs={'two':dict(n=2),'three':{},'aggressive':dict(premium=True),
             'deep':dict(premium=True,deep=True),'repay':dict(second='repay'),
             'one_again':dict(second='alone'),'no_bids':dict(second='empty'),
             'fast':dict(gap='soon'),'late':dict(gap='late'),'once':dict(second='none'),
             'immediate':dict(threshold=1800),'last_credit':dict(second='alone',threshold=1800),
             'reward':dict(reward=450)}
    out=ROOT/'outputs/repeat-auction-90d'
    out.mkdir(exist_ok=True)
    rows=[]
    for k,cfg in configs.items():
        for seed in ((1,2,3,4,5) if k in ('two','three','aggressive','deep') else (1,)):
            r=run(k,seed,**cfg)
            rows.append(r)
        print(k,flush=True)
    (out/'results.json').write_text(json.dumps(rows,ensure_ascii=False,indent=2),encoding='utf-8')
