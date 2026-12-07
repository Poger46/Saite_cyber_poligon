"""Hourly game economy and bankruptcy auctions. Run from the workspace root."""
from collections import Counter
from pathlib import Path
import json
import random

from stress_economy_90d import Corp


ROOT = Path(__file__).resolve().parents[1]
RICH = 'R'
HOURS = 90 * 24
BUYERS = ['R', 'B', 'C']
SELLERS = ['S' + str(i) for i in range(1, 7)]
DAYS = [11, 21, 31, 41, 51, 61]


class Firm(Corp):
    def __init__(self, name):
        super().__init__(name, 12, 120)
        self.locked = False
        self.back = 0
        self.kit_allowed = False
        self.kits = 0
        self.extras = 0
        self.personal = 0
        self.sunk = 0
        self.immune_until = 0
        self.used_immunity = False
        if name == RICH:
            self.cash += 20000

    def visit(self):
        if self.locked or self.hour < self.back:
            return
        # Optional recovery purchase after liquidation. Reserve one interval's upkeep.
        if self.kit_allowed and not self.nodes and not self.debt and self.cash >= 1920:
            self.cash -= 1800
            self.metrics['capex'] += 1800
            self.add('gpu')
            self.add('storage')
            self.kits += 1
            self.kit_allowed = False
        super().visit()

    def installed(self, kind):
        return sum(n['level'] for n in self.nodes if n['kind'] == kind)


def simulate(label, bidders=1, strategy='silent', cap=False, kit=False, award=0,
             simultaneous=False, shock=True, competition='equal', seed=1, all_others=False, reentry=False):
    rng = random.Random(seed)
    firms = {name: Firm(name) for name in BUYERS + SELLERS}
    cases = {}
    wins = Counter()
    last_win = {}
    sales = []
    theft_total = 0
    traces = []
    peak_gpu = 0
    wages = 0
    starts = {s: 24 * ((31 if simultaneous else d) - 1) for s,d in zip(SELLERS,DAYS)}
    if all_others:
        starts.update(B=70*24,C=75*24)
    for h in range(HOURS):
        for s in starts:
            f = firms[s]
            if shock and starts[s] == h:
                # Exogenous cash loss just before a bill, no material loss.
                f.sunk += f.cash
                f.cash = 0
                for n in f.stores():
                    n['configured'] = False
                    n['mode'] = 'accumulate'
                delay = {'silent': 216, 'return5': 120, 'late': 156, 'sell': 12}[strategy]
                f.back = h + delay
                cases[s] = dict(start=h, deadline=h+168, state='waiting', bid=None,
                                price=0, productive=None, streak=0, sold=False)
        for s,c in cases.items():
            f = firms[s]
            if c['state'] == 'waiting' and f.back == h and h < c['deadline']:
                if strategy == 'sell':
                    c['deadline'] = h
                else:
                    c.update(state='repaying',deadline=h+48)
            if c['state'] in ('waiting','repaying') and h == c['deadline'] and f.debt:
                c.update(state='lot', opened=h, closes=h+24, floor=f.debt)
                f.locked = True
            if c['state'] != 'lot':
                continue
            if h == c['opened'] + 12:
                # Proxy bidding, incremental step 1. Reserves for simultaneous lots share cash.
                value = sum({'gpu':1000,'storage':800,'support':500}[n['kind']]*n['level']
                            for n in f.nodes) + 4*f.data()
                offers = []
                order = BUYERS[:bidders]
                if reentry:
                    order += [n for n in SELLERS if n!=s and cases.get(n,{}).get('sold') and
                              h>=firms[n].back and not firms[n].nodes]
                rng.shuffle(order)
                for b in order:
                    buyer = firms[b]
                    pending = any(x['state']=='lot' and x['bid']==b for x in cases.values())
                    if b==s or buyer.debt or (cap and (pending or c['closes']-last_win.get(b,-10000)<720)):
                        continue
                    fraction = 0.9 if competition=='priority' and b==RICH else 0.6
                    ceiling = min(buyer.cash, int(value*fraction))
                    if ceiling >= c['floor']:
                        offers.append((ceiling,b))
                offers.sort(key=lambda t:t[0], reverse=True)
                if offers:
                    budget,b = offers[0]
                    price = min(budget,max(c['floor'],offers[1][0]+1)) if len(offers)>1 else c['floor']
                    firms[b].cash -= price
                    c.update(bid=b,price=price)
            if h == c['closes']:
                b = c['bid']
                f.locked = False
                if b:
                    buyer = firms[b]
                    assert c['price']>=f.debt and f.debt==c['floor']
                    f.cash += c['price']-f.debt
                    f.metrics['paid'] += f.debt
                    f.debt=0
                    old_data = buyer.data() + f.data()
                    gpu, stores = f.installed('gpu'),f.installed('storage')
                    buyer.nodes.extend(f.nodes)
                    f.nodes=[]
                    assert buyer.data()==old_data
                    f.kit_allowed=kit
                    wins[b]+=1
                    last_win[b]=h
                    c.update(sold=True,state='sold')
                    sales.append(dict(day=1+h//24,seller=s,buyer=b,price=c['price'],floor=c['floor'],gpu=gpu,stores=stores))
                else:
                    c['state']='no_bids'
        for name,f in firms.items():
            # Sensitivity: one completed L2 system victory per active day, after recovery only.
            if award and h%24==6 and f.last_productive and not f.debt and h>=f.back and not f.locked and f.actions>=3:
                f.use(3)
                f.cash+=award
                f.extras+=award
                wages+=600-award
            f.tick(h)
            if name in cases:
                c=cases[name]
                if h==c['start']:
                    assert f.debt>0
                    c['initial_debt']=f.debt
                if not f.debt and c['state'] in ('waiting','repaying'):
                    c['state']='paid'
                active = f.last_productive and not f.debt
                if active and not f.used_immunity:
                    f.used_immunity=True
                    f.immune_until=h+24
                c['streak']=c['streak']+1 if active else 0
                if c['streak']==24 and c['productive'] is None:
                    c['productive']=h-23-c['start']
        # Regular game transfers with a shared victim quota, only off active stock.
        # Four staggered slots per day, each <=10 units. Simplified successful accesses.
        if h>=48 and h%6==4:
            a=firms[BUYERS[(h//6)%3]]
            target=firms[SELLERS[(h//24)%6]]
            if h>=168 or (h%24<12):
                dst=next((x for x in a.stores() if x['online'] and x['data']<100*x['level']),None)
                src=max((x for x in target.stores() if x['online']),key=lambda x:x['data'],default=None)
                if (dst and src and not target.locked and h>=target.immune_until and a.actions>=3
                        and a.power()-a.background()>=24 and any(n['kind']=='support' and n['online'] for n in a.nodes)):
                    q=min(10,src['data'],100*dst['level']-dst['data'])
                    if q:
                        src['data']-=q
                        dst['data']+=q
                        a.use(3)
                        theft_total+=q
        # Global conservation includes auction escrow and excludes external stress withdrawals.
        cash_total=sum(f.cash for f in firms.values())+sum(c['price'] for c in cases.values() if c['state']=='lot')
        cash_expected=2500*len(firms)+20000+sum(f.metrics['income']+f.metrics['external_income']+
                            f.extras-f.metrics['paid']-f.metrics['capex']-f.sunk for f in firms.values())
        assert cash_total==cash_expected
        assert all(f.cash>=0 and f.debt==f.metrics['billed']-f.metrics['paid'] for f in firms.values())
        assert sum(f.data() for f in firms.values())==sum(40+f.metrics['produced']-f.metrics['burned']-f.metrics['data_upgrades'] for f in firms.values())
        if h%24==23:
            share=firms[RICH].installed('gpu')/sum(f.installed('gpu') for f in firms.values())
            peak_gpu=max(peak_gpu,share)
            traces.append(round(100*share,2))
    return dict(label=label,seed=seed,params=dict(bidders=bidders,strategy=strategy,cap=cap,kit=kit,
                award=award,simultaneous=simultaneous,competition=competition,shock=shock,
                all_others=all_others,reentry=reentry),
                wins=dict(wins),sales=sales,cases=cases,rich_gpu_pct=traces[-1],rich_peak_gpu_pct=round(100*peak_gpu,2),
                daily_gpu_pct=traces,theft=theft_total,personal_credits=wages,
                final={n:dict(cash=f.cash,debt=f.debt,gpu=f.installed('gpu'),storage=f.installed('storage'),kits=f.kits)
                       for n,f in firms.items()})


if __name__=='__main__':
    configs = {'control':dict(shock=False), 'return5':dict(strategy='return5'),
        'late':dict(strategy='late'), 'nosale':dict(bidders=0), 'solo':{},
        'equal':dict(bidders=3), 'priority':dict(bidders=3,competition='priority'),
        'simultaneous':dict(bidders=3,simultaneous=True,competition='priority'),
        'sell':dict(strategy='sell'), 'kit':dict(kit=True), 'cooldown':dict(cap=True),
        'both':dict(cap=True,kit=True), 'reward':dict(award=450),
        'reward3':dict(award=450,bidders=3,competition='priority'),
        'both3':dict(bidders=3,cap=True,kit=True,competition='priority'),
        'all8':dict(all_others=True), 'reentry':dict(reentry=True,competition='priority'),
        'equal_kit':dict(kit=True,bidders=3)}
    runs=[]
    for label,cfg in configs.items():
        for seed in ((1,2,3,4,5) if label=='equal' else (1,)):
            runs.append(simulate(label,seed=seed,**cfg))
    out=ROOT/'outputs/auction-90d'
    out.mkdir(exist_ok=True)
    (out/'results.json').write_text(json.dumps(runs,ensure_ascii=False,indent=2),encoding='utf-8')
    for r in runs:
        cases=list(r['cases'].values())
        print(r['label'],r['seed'],r['wins'],r['rich_gpu_pct'],r['rich_peak_gpu_pct'],
              [c['productive'] for c in cases],[(s['price'],s['floor']) for s in r['sales']])
