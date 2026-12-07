"""Reproduce the 90-day comparison for a 50–75 percent auction band."""
import json
from collections import Counter
from itertools import product

from audit_game_economy import ROOT, simulate
from auction_price_band import quote
from check_auction_cascade import run

DEST=ROOT/'outputs'/'auction-band-90d'


def full_runs():
    previous=json.loads((ROOT/'outputs/upkeep-carry-90d/auction-debt.json').read_text(encoding='utf-8'))
    rows=[]
    for ref in previous['runs']:
        if not ref['cases']:continue
        args=ref['assumptions']
        old=simulate(ref['scenario'],carry=True,transfer_debt=True,**args)
        assert old['snapshots']==ref['snapshots'] and old['cases']==ref['cases']
        new=simulate(ref['scenario'],carry=True,transfer_debt=True,price_band=True,**args)
        assert all(not new['shocks'][b] for b in ('R','B','C') if b in new['shocks'])
        rows.append(dict(scenario=ref['scenario'],old=old,new=new))
        print(ref['scenario'],[(c.get('basis'),c['state'],c.get('reason'),c.get('floor'),c.get('price')) for c in new['cases']],flush=True)
    return rows


def controlled():
    rows=[]
    for debt,cash_a,cash_b in product((56,187,188,300),(142,400,480,1000),(100,400)):
        pair=dict(opening_debt=debt,a_cash=cash_a,b_cash=cash_b)
        name=f'{debt}-{cash_a}-{cash_b}'
        for band in (False,True):
            r=run(name,**pair,price_band=band,sellers_return=True)
            rows.append(dict(parameters=pair,band=band,**r))
    for band in (False,True):
        counts=Counter()
        for row in [r for r in rows if r['band']==band]:
            events=row['events']
            counts['chains']+=sum(e['action']=='default' and e['company'] in ('A','B','C') for e in events)>=2
            for e in events:
                counts[e.get('reason',e['action'])]+=1
        print(band,counts,flush=True)
    return rows


if __name__=='__main__':
    import sys
    DEST.mkdir(exist_ok=True)
    if 'stress' in sys.argv:
        (DEST/'stress.json').write_text(json.dumps(controlled(),indent=2),encoding='utf-8')
    elif 'demand' in sys.argv:
        rows=[]
        for strong,band in product((False,True),repeat=2):
            r=simulate('investment valuation',group=True,attack=True,crisis='sell',repeat=True,
                       strong=strong,carry=True,transfer_debt=True,price_band=band,investor_value=True)
            rows.append(dict(strong=strong,band=band,**r))
            print(strong,band,[(c['state'],c.get('leader'),c['price']) for c in r['cases']],flush=True)
        (DEST/'demand.json').write_text(json.dumps(rows,indent=2),encoding='utf-8')
    else:
        (DEST/'economy.json').write_text(json.dumps(full_runs(),indent=2),encoding='utf-8')
