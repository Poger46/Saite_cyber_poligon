"""Matched 90-day comparison of credits per batch, after accepting the finance previews."""
import json
import sys
from itertools import product
from audit_game_economy import DAY, ROOT, simulate
from check_complete_mvp_economy import BASE, AUCTION, BLOCKED
from check_blocked_auction_recovery import simulate as recovery, SCHEDULE

OUT=ROOT/'outputs'/'monetization-rates-90d'
SCENARIOS={
    'twice':{},'active':dict(interval=4),'weekly':dict(interval=168),
    'theft':dict(attack=True),'raid_l2':dict(wins=1,pct=25),
    'five_day_pause':dict(attack=True,crisis='return'),
    'two_sales':AUCTION,'no_buyers':dict(AUCTION,auction_buyers=0),
    'keep':BLOCKED,'sell':dict(BLOCKED,gateway_policy='relist'),
    'sell_no_bid':dict(BLOCKED,gateway_policy='relist',auction_buyers=0),
    'weekly_sale':dict(BLOCKED,gateway_policy='relist',interval=168),
    'weekly_no_savings':dict(BLOCKED,gateway_policy='relist',interval=168,save_for_kit=False),
    'deep_debt':dict(BLOCKED,opening_debt=24000),
}


def first_reached(history,target,after,until):
    current=0
    for tick,n in history:
        if tick>after:break
        current=n
    if current>=target:return after
    return next((t for t,n in history if after<t<until and n>=target),None)


def summarize(r):
    final=r['snapshots']['90']['S']
    episodes=[]
    for i,(shock,size) in enumerate(r['pre_crisis']):
        until=r['pre_crisis'][i+1][0] if i+1<len(r['pre_crisis']) else 90*DAY+1
        resumed=next((end for start,end in final['resumes'] if shock<=start<=end<until),None)
        # Compare functioning fleets after positive production, sampled at the next full game hour.
        sample=((resumed+5)//6)*6 if resumed is not None else None
        previous=first_reached(r['operating_history'],max(1,size),sample,until) if sample is not None else None
        ten=first_reached(r['operating_history'],10,sample,until) if sample is not None else None
        episodes.append(dict(start=shock,pre_stores=size,resumed=resumed,restored=previous,ten=ten))
    return dict(stores=[r['snapshots'][str(d)]['S']['stores'] for d in (7,30,60,90)],
                cash=final['cash'],debt=final['debt'],monetization=final['monetization'],paid=final['paid'],
                awards=final['awards'],gateway_paid=final['gateway_paid'],working=final['own_recent_output'],
                shutdowns=final['shutdowns'],episodes=episodes)


def main(rate):
    OUT.mkdir(exist_ok=True)
    runs=[]
    for name,p in SCENARIOS.items():
        args=BASE|dict(use_forecast=True,save_for_kit=True,observe_fleet=True,batch_income=rate)|p
        r=simulate(name,**args)
        for c in r['cases']:
            if c['state']=='sold':
                assert c['price']+c['assumed']<=c['basis']*3//4 and c['debt_due']==c['close']+6
        runs.append(dict(settings=args,summary=summarize(r),**r))
    (OUT/f'rate-{rate}.json').write_text(json.dumps(runs,indent=2),encoding='utf-8')
    print(rate,len(runs),flush=True)


def stress(rate):
    OUT.mkdir(exist_ok=True)
    rows=[]
    for policy,amount,activity,purse in product(('repay','relist'),(188,300,1800,24000),SCHEDULE,(0,250,1000)):
        rows.append(recovery(policy,amount,activity,purse,careful_bids=True,kit_savings=True,batch_income=rate))
    (OUT/f'stress-{rate}.json').write_text(json.dumps(rows,indent=2),encoding='utf-8')
    print(rate,len(rows),flush=True)


def diagnostic(rate):
    rows=[]
    for extra in ({'configure_kit_on_purchase':True},{'kit_buffer':200,'configure_kit_on_purchase':True}):
        opts=BASE|SCENARIOS['weekly_sale']|dict(batch_income=rate,observe_fleet=True,use_forecast=True,save_for_kit=True)|extra
        r=simulate('weekly_configured',**opts)
        rows.append(dict(settings=opts,summary=summarize(r),**r))
    (OUT/f'diagnostic-{rate}.json').write_text(json.dumps(rows,indent=2),encoding='utf-8')


if __name__=='__main__':
    fn=stress if 'stress' in sys.argv else diagnostic if 'diagnostic' in sys.argv else main
    fn(int(sys.argv[1]))
