"""90 days from first blocked listing. Compare the same firms under three policies."""
import json
from itertools import product
from collections import Counter

from auction_price_band import change_owner, fleet_basis, place_bid, quote
from audit_game_economy import DAY, Economy, ROOT

HALF_DAY=DAY//2
POLICIES=('manual','repay','relist')
SCHEDULE={'twice':(2,HALF_DAY),'late':(30,HALF_DAY),'weekly':(7,7*DAY),'absent':(91,DAY)}


def simulate(policy,principal,activity,purse,second_purse=400,careful_bids=False,kit_savings=False,
             batch_income=50):
    sellers=('S','T')
    wallets={'S':0,'T':0,'A':purse,'B':second_purse,'C':1000}
    firms={k:Economy(k,carry=True) for k in wallets}
    for k,f in firms.items():
        f.batch_income=batch_income
        f.cash=wallets[k]
        f.external=0
        for n in f.nodes:
            n['online']=False
            n['remainder']=2 if k in sellers else 0
        if k in sellers:
            assert fleet_basis(f)==500 and len(f.nodes)==3
            f.debt=f.metrics['billed']=principal
    counts=Counter()
    events=[]
    cases={}
    first_free={}
    first_output={}
    last_output={}

    def open_or_block(k,t):
        f=firms[k]
        q=(sum(n['remainder'] for n in f.nodes)+5)//6
        basis=fleet_basis(f)
        floor,ceiling=quote(basis,f.debt,f.debt+q,10)
        case=cases[k]
        if floor>ceiling:
            case.update(state='blocked',check=t+HALF_DAY)
            return
        case.update(state='lot',floor=floor,ceiling=ceiling,close=t+DAY,leader=None,price=0,assumed=f.debt+q)
        counts['opened_'+('initial' if k in sellers else 'buyer')]+=1
        buyer={'S':'A','T':'A','A':'B','B':'C'}.get(k)
        if buyer:
            if careful_bids:
                b=firms[buyer]
                other=sum(v['assumed'] for v in cases.values() if v.get('state')=='lot' and v.get('leader')==buyer)
                pending=sum(charge for _,charge in b.assumed_upkeep.values())
                if b.cash < floor+case['assumed']+other+pending+b.cost():
                    return
            place_bid(firms,case,buyer,floor,t)

    def close(k,t,c):
        f=firms[k]
        if c['leader'] is None:
            # One listing only. Debt-only payments can continue without relisting.
            c.update(state='keep',check=t+HALF_DAY)
            counts['no_bid']+=1
            return
        b=firms[c['leader']]
        price=b.reserve.pop(c['id'])
        f.close_lot_remainders(f.nodes,transfer=True)
        assert price+f.debt<=3*fleet_basis(f)//4 and price==c['price']
        f.cash+=price
        b.assumed_upkeep[c['id']]=(t+6,f.debt)
        change_owner(f,b,price)
        for n in f.nodes:
            assert not n['accrued'] and not n['online']
            b.serial+=1
            n.update(origin=t,serial=b.serial)
        b.nodes.extend(f.nodes)
        f.nodes=[]
        f.entitlements[c['id']]=None
        events.append([t,'sale',k,b.name,price,f.debt])
        f.debt=0
        c['state']='sold'

    def sweep(f,c):
        limit=f.debt
        if c['state']=='blocked' and policy=='relist':
            rounding=(sum(n['remainder'] for n in f.nodes)+5)//6
            target=max(0,(3*fleet_basis(f)//4-rounding)//2)
            limit=max(0,f.debt-target)
        amount=min(limit,f.external)
        if f.actions and amount:
            f.use()
            f.external-=amount
            f.metrics['external_income']+=amount
            f.metrics['paid']+=amount
            f.debt-=amount
            acquired=min(f.unpaid_acquisition,amount)
            f.unpaid_acquisition-=acquired
            f.acquired_basis+=acquired

    for k in sellers:
        cases[k]=dict(id=k,name=k)
        open_or_block(k,0)
        assert cases[k]['state']=='blocked'
    first_day,interval=SCHEDULE[activity]
    checkpoints={}
    for t in range(1,90*DAY+1):
        for k,f in firms.items():
            before=f.metrics['produced']+f.metrics['burned']
            f.step(t)
            if f.metrics['produced']+f.metrics['burned']>before:
                first_output.setdefault(k,t)
                last_output[k]=t
            if f.shocks and f.shocks[-1]['t']==t:
                counts['defaults_'+k]+=1
                assert k not in cases or cases[k]['state'] in ('paid','sold','keep')
                cases[k]=dict(id=f'{k}-{t}',name=k,state='wait',deadline=t+7*DAY)
                events.append([t,'default',k,f.debt])
        for k,c in cases.items():
            f=firms[k]
            if c['state']=='wait' and t==c['deadline']:
                open_or_block(k,t)
            if c['state']=='lot' and t==c['close']:
                close(k,t,c)
            if policy!='manual' and c['state'] in ('blocked','keep') and t==c['check']:
                sweep(f,c)
                c['check']=t+HALF_DAY
                if f.debt and c['state']=='blocked' and policy=='relist':
                    open_or_block(k,t)
            if kit_savings and c['state']=='sold' and not f.nodes and not f.debt and t%HALF_DAY==0 and f.actions:
                amount=min(f.external,max(0,1920-f.cash))
                if amount:
                    f.use()
                    f.external-=amount
                    f.cash+=amount
                    f.metrics['external_income']+=amount
            if k in sellers and t>=first_day*DAY and (t-first_day*DAY)%interval==0 and c['state']!='lot':
                f.login(0,2,25,0,False)
                if f.debt and c['state']=='blocked' and policy=='relist':
                    # Preserve the sweep clock if a manual partial payment still leaves it blocked.
                    q=(sum(n['remainder'] for n in f.nodes)+5)//6
                    low,high=quote(fleet_basis(f),f.debt,f.debt+q,10)
                    if low<=high:open_or_block(k,t)
            if not f.debt:
                if c['state'] in ('blocked','keep','wait'):c['state']='paid'
                if k in sellers:first_free.setdefault(k,t)
        if t%6==0:
            cash=sum(f.cash+sum(f.reserve.values()) for f in firms.values())
            kits=sum(x is not None for f in firms.values() for x in f.entitlements.values())
            assert cash==sum(wallets.values())+sum(f.metrics['external_income']+f.metrics['income']-f.metrics['paid'] for f in firms.values())-1800*kits
            assert sum(f.debt+sum(v for _,v in f.assumed_upkeep.values()) for f in firms.values())==sum(f.metrics['billed']-f.metrics['paid'] for f in firms.values())
            assert all(f.cash>=0 and f.debt>=0 for f in firms.values())
            assert sum(len(f.nodes) for f in firms.values())==15+2*kits
        if t in (30*DAY,60*DAY,90*DAY):
            checkpoints[t//DAY]={k:[f.debt,f.cash,len(f.nodes)] for k,f in firms.items()}
    return dict(policy=policy,debt=principal,activity=activity,purse=purse,second_purse=second_purse,events=events,
                first_free=first_free,first_output=first_output,last_output=last_output,
                counts=dict(counts),checkpoints=checkpoints)


def main():
    out=ROOT/'outputs'/'blocked-auctions-90d'
    out.mkdir(exist_ok=True)
    for policy in POLICIES:
        rows=[simulate(policy,d,a,p) for d,a,p in product((188,300,1800,24000),SCHEDULE,(0,250,1000))]
        (out/f'{policy}.json').write_text(json.dumps(rows,indent=2),encoding='utf-8')
        print(policy,len(rows),flush=True)
    edge=[simulate(p,300,'twice',250,150) for p in POLICIES]
    assert {e[2] for e in edge[-1]['events'] if e[1]=='default'}=={'A','B'}
    (out/'two_thin_buyers.json').write_text(json.dumps(edge,indent=2),encoding='utf-8')


if __name__=='__main__':main()
