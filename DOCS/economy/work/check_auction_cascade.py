"""Controlled 90-day auction stress test. Tick length: 10 game minutes."""
import json
from audit_game_economy import DAY, Economy, ROOT
from stress_repeat_auctions import bid
from auction_price_band import quote, fleet_basis, change_owner


def run(name, a_cash, b_cash=100, next_bidder=True, response='silent', own_hour=False,
        price_band=False, opening_debt=56, sellers_return=False, start_percent=50):
    treasuries = {'S': 0, 'T': 0, 'A': a_cash, 'B': b_cash, 'C': 1000}
    firms = {key: Economy(key, carry=True) for key in treasuries}
    for key, firm in firms.items():
        firm.cash = treasuries[key]
        for node in firm.nodes:
            node['online'] = False
        if key in ('S', 'T'):
            firm.debt = opening_debt
            firm.metrics['billed'] = opening_debt
            for node in firm.nodes:
                node['remainder'] = 2  # Three thirds total one credit at transfer.
    initial_nodes = sum(len(f.nodes) for f in firms.values())
    initial_cash = sum(treasuries.values())
    cases = []
    events = []
    snapshots = {}
    restarted=set()

    def log(t, action, who, **details):
        events.append(dict(hour=t/6, action=action, company=who, **details))

    def open_lot(case, t):
        seller = case['name']
        floor = firms[seller].debt
        case.update(state='lot', floor=floor, close=t+DAY, leader=None, price=0)
        amount=floor+(sum(n['remainder'] for n in firms[seller].nodes)+5)//6
        basis=fleet_basis(firms[seller])
        case['reason']='no_participants'
        if price_band:
            floor,ceiling=quote(basis,floor,amount,start_percent)
            case.update(floor=floor,ceiling=ceiling)
            if floor>ceiling:case['reason']='debt'
        log(t,'open',seller,basis=basis,opening_debt=firms[seller].debt,assumed=amount,floor=floor,
            ceiling=case.get('ceiling'))
        candidate = {'S':'A', 'T':'A', 'A':'B', 'B':'C'}.get(seller)
        if candidate and case['reason']!='debt' and (seller in ('S','T') or next_bidder):
            if not bid(firms, case, candidate, floor):case['reason']='cash'

    def sell(case, t):
        seller = firms[case['name']]
        if not case['leader']:
            case['state'] = 'no_bid'
            log(t, 'no_bid', seller.name, debt=seller.debt, reason=case['reason'])
            return
        winner = firms[case['leader']]
        price = winner.reserve.pop(case['id'])
        assert price == case['price'] and seller.nodes
        assert all(not n['online'] and not n['accrued'] for n in seller.nodes)
        seller.cash += price
        if price_band:
            assert price<=case['ceiling']
            change_owner(seller,winner,price)
        seller.close_lot_remainders(seller.nodes, transfer=True)
        amount = seller.debt
        seller.debt = 0
        winner.assumed_upkeep[case['id']] = (t+6, amount)
        for node in seller.nodes:
            winner.serial += 1
            node.update(origin=t, serial=winner.serial)
        winner.nodes.extend(seller.nodes)
        seller.nodes = []
        seller.entitlements[case['id']] = None
        case['state'] = 'sold'
        log(t, 'sale', seller.name, buyer=winner.name, bid=price, assumed=amount)

    for key in ('S', 'T'):
        case = dict(id=key, name=key)
        cases.append(case)
        open_lot(case, 0)

    for t in range(1, 90*DAY+1):
        for key, firm in firms.items():
            due = sum(amount for tick, amount in firm.assumed_upkeep.values() if tick == t)
            before = firm.cash
            produced=firm.metrics['produced']
            firm.step(t)
            if sellers_return and key in ('S','T') and key not in restarted and firm.metrics['produced']>produced:
                restarted.add(key)
                log(t,'first_production',key)
            if due:
                log(t, 'due', key, assumed=due, cash_before=before, overdue=firm.debt)
            if firm.shocks and firm.shocks[-1]['t'] == t:
                assert not any(c['name']==key and c['state'] in ('wait','restore','lot') for c in cases)
                state = 'restore' if key=='A' and response!='silent' else 'wait'
                cases.append(dict(id=f'{key}-{t}', name=key, state=state,
                                  deadline=t+(2 if state=='restore' else 7)*DAY))
                log(t, 'default', key, debt=firm.debt)
        for case in cases:
            firm = firms[case['name']]
            if (case['state']=='restore' and response=='gateway' and t%(DAY//2)==0
                    and t < case['deadline']):
                firm.visit()
                if not firm.debt:
                    case['state']='paid'
                    log(t, 'recovered', firm.name, cash=firm.cash)
            if case['state'] in ('restore','wait') and t==case['deadline']:
                open_lot(case, t)
            if case['state']=='lot' and t==case['close']:
                sell(case, t)
        if own_hour and t in (DAY,DAY+6):
            for node in firms['A'].nodes[:2]:
                node['online'] = t==DAY
        if sellers_return and t>=2*DAY and t%(DAY//2)==0:
            for key in ('S','T'):
                if not any(c['name']==key and c['state']=='lot' for c in cases):
                    firms[key].login(0,2,25,0,False)
        assert all(f.cash>=0 and f.debt>=0 for f in firms.values())
        kits=sum(tick is not None for f in firms.values() for tick in f.entitlements.values())
        assert sum(len(f.nodes) for f in firms.values())==initial_nodes+2*kits
        cash=sum(f.cash+sum(f.reserve.values()) for f in firms.values())
        assert cash==initial_cash+sum(f.metrics['external_income']+f.metrics['income']-f.metrics['paid'] for f in firms.values())-1800*kits
        unpaid=sum(f.debt+sum(v for _,v in f.assumed_upkeep.values()) for f in firms.values())
        assert unpaid==sum(f.metrics['billed']-f.metrics['paid'] for f in firms.values())
        if t in (30*DAY,60*DAY,90*DAY):
            snapshots[t//DAY]={k:dict(debt=f.debt,cash=f.cash,nodes=len(f.nodes))
                               for k,f in firms.items()}
    return dict(name=name,treasuries=treasuries,events=events,snapshots=snapshots)


def main():
    cases=[
        ('covered',dict(a_cash=226),[]),
        ('short_one',dict(a_cash=225,response='gateway'),['A']),
        ('only_A',dict(a_cash=142,b_cash=168),['A']),
        ('cascade',dict(a_cash=142),['A','B']),
        ('recovered',dict(a_cash=142,response='gateway'),['A']),
        ('restore_expires',dict(a_cash=142,response='inactive'),['A','B']),
        ('no_bids',dict(a_cash=142,next_bidder=False),['A']),
        ('own_upkeep',dict(a_cash=226,own_hour=True,b_cash=1000),['A']),
        ('own_covered',dict(a_cash=236,own_hour=True),[]),
    ]
    results=[]
    for name,args,expected in cases:
        r=run(name,**args)
        assert [e['company'] for e in r['events'] if e['action']=='default']==expected
        results.append(r)
        print(name, [(e['hour'],e['action'],e['company'],e.get('debt',e.get('overdue')))
                     for e in r['events'] if e['action']!='sale'])
    cascade=next(r for r in results if r['name']=='cascade')
    assert [e['assumed'] for e in cascade['events'] if e['action']=='due']==[114,84,68]
    assert cascade['snapshots'][90]['C']['debt']==0
    no_bid=next(r for r in results if r['name']=='no_bids')
    assert no_bid['snapshots'][90]['A']['debt']==84
    dest=ROOT/'outputs/upkeep-carry-90d'/ 'auction-cascade.json'
    dest.write_text(json.dumps(results,indent=2,ensure_ascii=False),encoding='utf-8')


if __name__=='__main__':main()
