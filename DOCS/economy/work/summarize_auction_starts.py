"""Summarize like-for-like sales, debt, and return to production."""
import json
from collections import Counter
from statistics import median
from check_auction_start_rates import OUT


def describe(mode, rows):
    counts=Counter()
    recovery=[]
    first_lots=[]
    for r in rows:
        if mode=='stress':
            events=r['events']
            defaults={e['company'] for e in events if e['action']=='default' and e['company'] in ('A','B','C')}
            counts['chains']+=len(defaults)>=2
            counts['default_scenarios']+=bool(defaults)
            for e in events:
                if e['action'] in ('sale','no_bid'):
                    prefix='initial' if e['company'] in ('S','T') else 'resale'
                    counts[prefix+'_'+e.get('reason','sold')]+=1
                if e['action']=='first_production':
                    recovery.append(round(e['hour']*6)-144)
            counts['initial_with_debt_d90']+=sum(r['snapshots']['90'][k]['debt']>0 for k in ('S','T'))
            counts['buyers_with_debt_d90']+=sum(r['snapshots']['90'][k]['debt']>0 for k in ('A','B','C'))
        else:
            for c in r['cases']:
                if 'close' not in c:continue
                counts[c['reason']]+=1
                f=r['snapshots']['90'][c['name']]
                counts['seller_episodes_with_debt_d90']+=f['debt']>0
                end=next((end for start,end in f['resumes'] if start==c['start']),None)
                if end is not None:
                    assert end>=c['close']
                    recovery.append(end-c['close'])
                bids=c.get('bids',[])
                counts['accepted_bids']+=len(bids)
                counts['competitive_lots']+=len({b['buyer'] for b in bids})>=2
                if c['name']=='S' and not any(l['scenario']==r['scenario'] for l in first_lots):
                    first_lots.append(dict(scenario=r['scenario'],basis=c['basis'],start=c['floor'],
                                           bid=c['price'],debt=c['assumed'],reason=c['reason'],bids=bids))
    return dict(counts=counts,recoveries=len(recovery),
                recovery_hours_after_close=dict(minimum=min(recovery)/6,median=median(recovery)/6,maximum=max(recovery)/6),
                first_lots=first_lots)


if __name__=='__main__':
    result={}
    for p in (10,20,30):
        result[p]={}
        for mode in ('standard','manual','stress','demand'):
            rows=json.loads((OUT/f'{mode}-{p}.json').read_text(encoding='utf-8'))
            result[p][mode]=describe(mode,rows)
    (OUT/'summary.json').write_text(json.dumps(result,indent=2),encoding='utf-8')
