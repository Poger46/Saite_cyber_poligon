"""Paired 90-day experiments for the per-server billing change."""
from copy import deepcopy
from pathlib import Path
import json
from audit_game_economy import DAY, Economy, ROOT, simulate


def pulsed(minutes):
    results=[]
    for carry in (False,True):
        f=Economy('support',carry=carry)
        f.nodes=[]
        f.add('support')
        f.cash=10000  # fixed fleet to measure the bill in isolation
        checkpoints={}
        for t in range(1,90*DAY+1):
            f.nodes[0]['online']=(t-1)%6<minutes//10
            f.step(t)
            if t in (6,12,18,DAY,30*DAY,90*DAY):
                checkpoints[t]=[f.metrics['billed'],f.nodes[0]['remainder']]
        exact=90*24*minutes*2//60
        if carry:
            assert f.metrics['billed']==exact and f.nodes[0]['remainder']==0
        results.append(dict(carry=carry,billed=f.metrics['billed'],exact=exact,checkpoints=checkpoints))
    return results


def isolation():
    f=Economy('independent balances',carry=True)
    f.nodes=[]
    f.add('support')
    f.add('support')
    for t in range(1,7):
        for n in f.nodes:n['online']=t<=2
        f.step(t)
    assert f.metrics['billed']==0 and [n['remainder'] for n in f.nodes]==[4,4]
    saved=deepcopy(f)
    for x in (f,saved):
        x.step(6)  # same clock after pause or replay
        x.nodes[1]['level']=2
        for t in range(7,13):
            x.nodes[0]['online']=t==7
            x.nodes[1]['online']=False
            x.step(t)
        assert x.metrics['billed']==1 and [n['remainder'] for n in x.nodes]==[0,4]
        for t in range(13,19):
            x.nodes[0]['online']=False
            x.nodes[1]['online']=t==13
            x.step(t)
        assert x.metrics['billed']==2 and [n['remainder'] for n in x.nodes]==[0,2]
    assert f.summary()==saved.summary()
    # Two thirds in total, one final credit; the third node belongs to another lot.
    for n in f.nodes:n['remainder']=2
    f.add('support')
    f.nodes[-1]['remainder']=3
    assert f.close_lot_remainders(f.nodes[:2])==(4,1)
    assert [n['remainder'] for n in f.nodes]==[0,0,3]
    assert f.close_lot_remainders(f.nodes[:2])==(0,0)


def main():
    isolation()
    previous=json.loads((ROOT/'outputs/all-economy-audit/results.json').read_text(encoding='utf-8'))
    runs=[]
    for reference in previous['runs']:
        if reference['global_bill']:continue
        params=reference['assumptions']
        baseline=simulate(reference['scenario'],**params)
        for day in ('30','90'):
            for name,old in reference['snapshots'][day].items():
                assert all(baseline['snapshots'][day][name][k]==v for k,v in old.items())
        runs.append(dict(scenario=reference['scenario'],previous=baseline,
                         accepted=simulate(reference['scenario'],carry=True,**params)))
    output=dict(credit_unit='one sixth per simulator unit',pulses={m:pulsed(m) for m in (10,20,60)},paired=runs)
    dest=ROOT/'outputs/upkeep-carry-90d'
    dest.mkdir(exist_ok=True)
    (dest/'results.json').write_text(json.dumps(output,indent=2,ensure_ascii=False),encoding='utf-8')
    for row in runs:
        x,y=(row[k]['snapshots']['90']['S'] for k in ('previous','accepted'))
        print(row['scenario'],(x['cash'],y['cash']),(x['stores'],y['stores']),(x['paid'],y['paid']),(x['shutdowns'],y['shutdowns']))


if __name__=='__main__':main()
