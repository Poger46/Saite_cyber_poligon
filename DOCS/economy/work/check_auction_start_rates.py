"""Paired 90-day auction runs, plus explicit bidding and reserve checks."""
import json
import sys
from itertools import product
from types import SimpleNamespace

from auction_price_band import place_bid, quote
from audit_game_economy import ROOT, simulate
from check_auction_cascade import run

OUT=ROOT/'outputs'/'auction-starts-90d'


def bid_checks():
    firms={k:SimpleNamespace(cash=300,debt=0,reserve={}) for k in ('S','A','B','C')}
    lot=dict(id=1,name='S',state='lot',floor=100,ceiling=160,close=24,leader=None,price=0)
    other=dict(lot,id=2)
    assert place_bid(firms,other,'A',130,0)
    assert not place_bid(firms,lot,'S',100,1)
    assert not place_bid(firms,lot,'A',99,1)
    assert place_bid(firms,lot,'A',100,1)
    assert not place_bid(firms,lot,'B',100,1)
    assert place_bid(firms,lot,'B',110,1)
    assert (firms['A'].cash,firms['A'].reserve)==(170,{2:130})
    assert place_bid(firms,lot,'B',115,2)
    assert firms['B'].cash==185
    assert not place_bid(firms,lot,'C',161,2)
    assert not place_bid(firms,lot,'C',160,24)
    assert place_bid(firms,lot,'C',160,23)
    assert not place_bid(firms,lot,'A',160,23)
    assert lot['leader']=='C' and firms['B'].cash==300
    assert sum(f.cash+sum(f.reserve.values()) for f in firms.values())==1200
    assert quote(500,187,188,10)==(187,187)
    for pct in (10,20,30):
        floor,cap=quote(500,188,189,pct)
        assert floor>cap


def main(mode):
    bid_checks()
    OUT.mkdir(exist_ok=True)
    archive=json.loads((ROOT/'outputs/auction-band-90d/economy.json').read_text(encoding='utf-8'))
    for pct in (10,20,30):
        runs=[]
        if mode=='stress':
            for d,a,b in product((56,187,188,300),(142,400,480,1000),(100,400)):
                runs.append(run(f'{d}-{a}-{b}',a,b,opening_debt=d,price_band=True,
                                sellers_return=True,start_percent=pct))
        elif mode=='standard':
            for row in archive:
                runs.append(simulate(row['scenario'],carry=True,transfer_debt=True,price_band=True,
                                     start_percent=pct,**row['old']['assumptions']))
        elif mode in ('manual','demand'):
            for strong in (False,True):
                runs.append(simulate('strong' if strong else 'equal',group=True,attack=True,
                                     crisis='sell',repeat=True,strong=strong,carry=True,
                                     transfer_debt=True,price_band=True,start_percent=pct,
                                     manual_bids=mode=='manual',investor_value=mode=='demand',
                                     track_buyer_defaults=True))
        else:
            raise ValueError(mode)
        if mode!='stress':
            for r in runs:
                for k in ('R','B','C'):
                    if r['shocks'].get(k):
                        assert any(c['name']==k for c in r['cases'])
                for c in r['cases']:
                    if c['state']=='sold':
                        assert c['floor']<=c['price']<=c['ceiling']
                        if mode=='manual':
                            bids=c['bids']
                            assert all(y['price']>x['price'] for x,y in zip(bids,bids[1:]))
                            assert c['leader']==bids[-1]['buyer']
        (OUT/f'{mode}-{pct}.json').write_text(json.dumps(runs,indent=2),encoding='utf-8')
        print(mode,pct,len(runs),flush=True)


if __name__=='__main__':main(sys.argv[1])
