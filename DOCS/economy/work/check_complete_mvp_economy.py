"""Reproduce the 90-game-day integrated audit and matched sensitivity runs."""
import json
import sys
from itertools import product
from audit_game_economy import ROOT, DAY, Economy, simulate, costs, verify_vectors, fixtures
from check_upkeep_carry import pulsed, isolation
from check_auction_start_rates import bid_checks
from check_blocked_auction_recovery import simulate as recovery, SCHEDULE

OUT=ROOT/'outputs'/'complete-mvp-economy-90d'
OUT.mkdir(exist_ok=True)
BASE=dict(carry=True,transfer_debt=True,price_band=True,start_percent=10,
          manual_bids=True,track_buyer_defaults=True,gateway_policy='repay')
AUCTION=dict(group=True,attack=True,crisis='sell',repeat=True)
BLOCKED=dict(group=True,attack=True,opening_debt=300)
SETS={
    'growth':{'twice':{},'active':dict(interval=4),'daily':dict(interval=24),
              'weekly':dict(interval=168),'theft':dict(attack=True),'trade_surplus':dict(sell_surplus=True),
              'raid1':dict(wins=1),'raid3':dict(wins=3,level=5),'personal0':dict(wins=1,pct=0),
              'personal100':dict(wins=1,pct=100),'jobs':dict(wins=1,jobpay=100),
              'return5':dict(attack=True,crisis='return')},
    'auctions':{'equal':AUCTION,'rich':dict(AUCTION,strong=True),'alone':dict(AUCTION,auction_buyers=1),
                'no_buyer':dict(AUCTION,auction_buyers=0),'kit_exact':dict(AUCTION,auction_buyers=1,kit_buffer=0),
                'high_demand':dict(AUCTION,investor_value=True)},
    'blocked':{'keep':BLOCKED,'sell':dict(BLOCKED,gateway_policy='relist'),
               'sell_no_bid':dict(BLOCKED,gateway_policy='relist',auction_buyers=0),
               'late':dict(BLOCKED,return_day=30),'deep_debt':dict(BLOCKED,opening_debt=24000),
               'no_login':dict(BLOCKED,return_day=91)},
    'payouts':{'repeat_l5':dict(wins=3,level=5,same_target=True),'solo_l2':dict(wins=1,solo=True)},
    'raid_pressure':{f'eight_raids_{q}':dict(attack=True,raid_interval=18,adult_limit=q) for q in (40,60,80)},
    'pricing':{'batch45':dict(batch_income=45),'batch40':dict(batch_income=40),
               'attack45':dict(batch_income=45,attack=True),'rich45':dict(AUCTION,batch_income=45,strong=True)}
}


def main(mode):
    if mode=='controls':
        isolation()
        bid_checks()
        result=dict(formulas=verify_vectors(),f=fixtures(),pulses={m:pulsed(m) for m in (10,20,60)})
        assert costs('storage',[1],1)==(480,23) and costs('storage',[1])==(1200,30)
    elif mode=='levels':
        result=[]
        for level in (1,2,5,6,7,10):
            f=Economy('fixed',carry=True)
            for n in f.nodes:
                n['online']=n['kind']!='support'
                if n['kind']=='storage':n.update(level=level,configured=True,data=0)
            f.cash=200000
            for tick in range(1,90*DAY+1):f.step(tick)
            assert not f.shocks and f.metrics['paid']==(6+level*4)*90*24
            result.append(dict(level=level,income=f.metrics['income'],paid=f.metrics['paid'],
                               net=f.cash-200000,data=f.data()))
    elif mode=='alternatives':
        result=[]
        for variant in ('careful_bids','kit_savings'):
            for principal,activity,wallet in product((188,300,1800,24000),SCHEDULE,(0,250,1000)):
                row=recovery('relist',principal,activity,wallet,**{variant:True})
                result.append(dict(variant=variant,**row))
            row=recovery('relist',300,'twice',250,150,**{variant:True})
            result.append(dict(variant=variant,**row))
    elif mode=='stress':
        result=[]
        for policy in ('repay','relist'):
            for principal,activity,wallet in product((188,300,1800,24000),SCHEDULE,(0,250,1000)):
                result.append(recovery(policy,principal,activity,wallet))
        for policy in ('repay','relist'):
            result.append(recovery(policy,300,'twice',250,150))
    else:
        result=[]
        for label,params in SETS[mode].items():
            opts=BASE|params
            row=simulate(label,**opts)
            row['options']=opts
            result.append(row)
            s=row['snapshots']['90']['S']
            print(label,s['stores'],s['cash'],s['debt'],s['shutdowns'],
                  [(c['name'],c['state']) for c in row['cases']],flush=True)
    (OUT/f'{mode}.json').write_text(json.dumps(result,indent=2),encoding='utf-8')


if __name__=='__main__':main(sys.argv[1])
