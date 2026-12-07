"""Re-run the accepted 90-day scenarios with debt assigned to the auction winner."""
import json
from audit_game_economy import Economy, ROOT, simulate


def check_deferred_payment():
    buyer=Economy('buyer',carry=True)
    buyer.nodes=[]
    buyer.cash=35
    buyer.assumed_upkeep['sale']=(6,60)
    for t in range(1,6):
        buyer.step(t)
        assert buyer.cash==35 and not buyer.debt
    buyer.step(6)
    buyer.step(6)
    assert buyer.cash==0 and buyer.debt==25 and buyer.metrics['paid']==35
    assert not buyer.assumed_upkeep


def main():
    check_deferred_payment()
    base=ROOT/'outputs/upkeep-carry-90d'
    previous=json.loads((base/'results.json').read_text(encoding='utf-8'))
    runs=[]
    for row in previous['paired']:
        prior=row['accepted']
        new=simulate(row['scenario'],carry=True,transfer_debt=True,**prior['assumptions'])
        sold=[case for case in new['cases'] if case['state']=='sold']
        for case in sold:
            assert case['seller_proceeds']==case['price'] and case['closing_debt']==0
            assert case['assumed']==case['floor']+case['closing_charge']
        if not sold:
            assert prior['snapshots']==new['snapshots']
        print(row['scenario'],[(c['price'],c['assumed'],c['leader']) for c in sold],
              [{k:run['snapshots']['90']['S'][k] for k in ('cash','stores','shutdowns')} for run in (prior,new)],flush=True)
        runs.append(new)
    (base/'auction-debt.json').write_text(json.dumps(dict(model_due_game_minutes=60,runs=runs),
                                                     indent=2,ensure_ascii=False),encoding='utf-8')


if __name__=='__main__':main()
