"""Reproduce the full-economy audit. Ten-minute grid; all amounts are game resources."""
import json
from collections import Counter, deque
from decimal import Decimal as D, ROUND_CEILING
from pathlib import Path
from stress_economy_30d import World
from stress_repeat_auctions import bid
from auction_price_band import quote, fleet_basis, change_owner, place_bid

ROOT = Path(__file__).resolve().parents[1]
PROFILE = json.loads((ROOT/'config/mvp-economy-r5.json').read_text())
DAY = 144  # ten-minute intervals


def costs(kind, levels, level=None):
    p = PROFILE['servers'][kind]
    f = 1+D('.5')*len(levels)+D('.15')*sum(n-1 for n in levels)
    if level is None:
        bases = (p['P'], p['purchase_data_base'])
        scale = f
    else:
        bases = (p['A'],p['B'])
        scale = f*level*D(level).sqrt()
    return tuple(int((base*scale).to_integral_value(rounding=ROUND_CEILING)) for base in bases)


def verify_vectors():
    vectors=json.loads((ROOT/'validation/economy-r5-vectors.json').read_text())
    golden=vectors['golden_attack']
    reward=300*golden['target_difficulty']
    personal=reward*golden['personal_rate_percent']//100
    assert personal==golden['personal_credit_delta']
    assert golden['start_credits']+reward-personal+10*PROFILE['data']['sale_price']==golden['final_credits']
    cases=vectors['cases']
    for c in cases:
        args=c['type'],c['owned_levels']
        assert costs(*args)==(c['buy_credits'],c['buy_data'])
        if 'upgrade_from' in c:
            lvl=c['upgrade_from']
            assert costs(*args,lvl)==(c['upgrade_credits'],c['upgrade_data'])
            p=PROFILE['servers'][c['type']]
            assert p['K']*(lvl+1)==c['new_characteristic'] and p['M']*(lvl+1)==c['new_hourly_upkeep']
    limits={}
    for kind in PROFILE['servers']:
        lvl=1
        while costs(kind,[lvl],lvl)[0]<=10**9:  # historical comparison only
            lvl+=1
        limits[kind]=[lvl,*costs(kind,[lvl],lvl)]
    lvl=1
    while costs('storage',[lvl],lvl)[1]<=100*lvl:
        lvl+=1
    # Feasibility at constant fleet composition. Each tranche fits both source caps.
    installment_cases=[]
    for kind,level,wallet,capacity in [('gpu',771,10**9,10**6),('storage',8,25000,800)]:
        price,material=costs(kind,[level],level)
        remaining=[price,material]
        paid=[0,0]
        transfers=0
        while any(remaining):
            for i,cap in enumerate((wallet,capacity)):
                amount=min(cap,remaining[i])
                paid[i]+=amount
                remaining[i]-=amount
            transfers+=1
        assert paid==[price,material]
        installment_cases.append(dict(kind=kind,level=level,credits=price,data=material,
                                      tranche_wallet=wallet,tranche_storage=capacity,transfers=transfers))
    assert 'wallet' not in PROFILE['limits']
    return dict(vectors=len(cases),first_price_above_former_billion=limits,first_lone_storage_block=[lvl,*costs('storage',[lvl],lvl)],
                installments=installment_cases)


class Economy(World):
    def __init__(self,name,interval=12,global_bill=False,carry=False):
        if global_bill and carry:
            raise ValueError('Per-server carry requires individual bills')
        self.carry=carry
        self.t=0
        self.serial=0
        super().__init__(name,interval,auto=True,a='.50',build_data=True,expand=False)
        self.global_bill=global_bill
        self.block_until=0
        self.reserve={}
        self.added=self.removed=self.awards=self.personal=self.wages=self.theft_in=self.theft_out=0
        self.ordinary_sales=self.corp_sale_income=0
        self.external_rem=0
        self.shocks=[]
        self.entitlements={}
        self.immunity_start=None
        self.resume=[]
        self.last_positive=None
        self.last_default=None
        self.raw_fee_units=self.round_delta=0
        self.closing_roundup_units=0
        self.assumed_upkeep={}
        self.debt_received=self.debt_transferred=0
        self.capex_at_sale=self.acquired_basis=self.unpaid_acquisition=0
        self.batch_income=50
        self.gateway_paid=0
        self.same_target=False
        self.solo=False
        self.configure_kit_on_purchase=False

    def add(self,k,data=0):
        super().add(k,data)
        self.serial+=1
        self.nodes[-1].update(origin=self.t,serial=self.serial,accrued=0,remainder=0,progress=0,convert=0)

    def step(self,t):
        if t==self.t:
            return
        if t!=self.t+1:
            raise ValueError('Replay missing ten-minute intervals in order')
        self.t=t
        self.hour=t/6
        if not t:
            return
        self.actions=min(20,self.actions+(t*10//15-(t-1)*10//15))
        self.external_rem+=10
        q,self.external_rem=divmod(self.external_rem,6)
        self.external=min(120,self.external+q)
        due=[]
        positive=False
        for n in self.nodes:
            if n['online']:
                n['accrued']+=self.fee(n)
                self.raw_fee_units+=self.fee(n)
                if n['kind']=='storage':
                    if n['configured']:
                        if n['data']>=60: n['mode']='monetize'
                        if n['data']<=10: n['mode']='accumulate'
                    if n['mode']=='accumulate':
                        n['progress']+=5
                        q,n['progress']=divmod(n['progress'],6)
                        q=min(q,100*n['level']-n['data'])
                        n['data']+=q
                        self.metrics['produced']+=q
                        positive|=q>0
                    elif n['data']>=5:
                        n['convert']+=1
                        if n['convert']==6:
                            n['convert']=0
                            n['data']-=5
                            self.metrics['burned']+=5
                            self.metrics['income']+=self.batch_income
                            self.cash+=self.batch_income
                            positive=True
            if (t-(0 if self.global_bill else n['origin']))%6==0:
                due.append(n)
        # All previous intervals accrue before any cash is tested.
        for deal,(due_tick,charge) in list(self.assumed_upkeep.items()):
            if due_tick!=t:continue
            del self.assumed_upkeep[deal]
            payment=min(self.cash,charge)
            self.acquired_basis+=payment
            self.unpaid_acquisition+=charge-payment
            self.cash-=payment
            self.metrics['paid']+=payment
            if payment<charge:
                if not self.debt:
                    self.shocks.append(dict(t=t,first=charge,cash=self.cash+payment))
                    self.last_default=t
                self.debt+=charge-payment
                for n in self.nodes:n['online']=False
        groups=[due] if self.global_bill else [[n] for n in sorted(due,key=lambda x:x['serial'])]
        for group in groups:
            units=sum(n['accrued'] for n in group)
            if self.carry:
                node=group[0]
                amt,node['remainder']=divmod(units+node['remainder'],6)
            else:
                amt=(units+3)//6
            self.round_delta+=amt*6-units
            for n in group: n['accrued']=0
            self.metrics['billed']+=amt
            if amt and (self.debt or self.cash<amt):
                if not self.debt:
                    self.shocks.append(dict(t=t,first=amt,cash=self.cash))
                    self.last_default=t
                self.debt+=amt
                for n in self.nodes:n['online']=False
            else:
                self.metrics['paid']+=amt
                self.cash-=amt
        if positive and not self.debt:
            self.last_positive=t
            if self.last_default is not None:
                self.resume.append([self.last_default,t])
                self.last_default=None
                if self.immunity_start is None:self.immunity_start=t

    def visit(self):
        debt_before=self.debt
        super().visit()
        paid=min(self.unpaid_acquisition,debt_before-self.debt)
        self.unpaid_acquisition-=paid
        self.acquired_basis+=paid

    def sweep_gateway(self,limit):
        amount=min(self.external,self.debt,limit)
        if not amount or not self.actions:return 0
        self.use()
        self.external-=amount
        self.debt-=amount
        self.metrics['external_income']+=amount
        self.metrics['paid']+=amount
        self.gateway_paid+=amount
        acquired=min(self.unpaid_acquisition,amount)
        self.unpaid_acquisition-=acquired
        self.acquired_basis+=acquired
        return amount

    def login(self,wins,level,pct,jobpay,expand,kit_buffer=120):
        if self.t<self.block_until:return
        self.visit()  # gateway sale, debt, restart, auto; expansion handled below
        if self.debt:return
        if not self.nodes and self.cash>=1800+kit_buffer:
            for deal,used in self.entitlements.items():
                if used is None:
                    self.cash-=1800
                    self.metrics['capex']+=1800
                    self.add('gpu')
                    self.add('storage')
                    if self.configure_kit_on_purchase and self.actions:
                        self.use()
                        self.nodes[-1]['configured']=True
                    self.entitlements[deal]=self.t
                    break
        if self.cost() and self.power()-self.background()>=24:
            for attempt in range(wins):
                if self.actions<3:break
                self.use(3)
                reward=300*level
                if self.same_target:reward=reward if attempt==0 else reward//2 if attempt==1 else 0
                personal=reward//6 if self.solo else reward*pct//100
                self.cash+=reward-personal
                self.awards+=reward
                self.personal+=personal
        if expand and all(n['online'] for n in self.nodes) and self.actions>=4:
            # One investment per visit; if short of power select GPU upgrade or purchase.
            if self.power()-self.background()-10<32:
                price,material,index=self.gpu_option()
                kind='gpu'
            else:
                price,material,index=self.price('storage'),self.data_price('storage'),None
                kind='storage'
            if (self.cash>=price+jobpay+24*(self.cost()+6)
                    and self.available_data()>=material):
                if index is None:self.buy(kind)
                else:self.improve_gpu((price,material,index))
                self.cash-=jobpay
                self.personal+=jobpay
                self.wages+=jobpay
                if kind=='storage' and self.actions:self.use();self.nodes[-1]['configured']=True

    def close_lot_remainders(self, nodes, transfer=False):
        units=sum(n['remainder'] for n in nodes)
        charge=(units+5)//6
        self.closing_roundup_units+=charge*6-units
        self.round_delta+=charge*6
        self.metrics['billed']+=charge
        payment=0 if transfer else min(charge,self.cash)
        self.cash-=payment
        self.metrics['paid']+=payment
        self.debt+=charge-payment
        for n in nodes:n['remainder']=0
        return units,charge

    def summary(self):
        return dict(cash=self.cash,personal=self.personal,data=self.data(),debt=self.debt,
                    unpaid_pending_units=sum(n['accrued'] for n in self.nodes),
                    remainder_units=sum(n['remainder'] for n in self.nodes),
                    accrued_units=self.raw_fee_units, billed=self.metrics['billed'],
                    closing_roundup_units=self.closing_roundup_units,
                    stores=len(self.stores()),gpu=sum(self.levels('gpu')),cost=self.cost(),
                    wages=self.wages,awards=self.awards,external_income=self.metrics['external_income'],
                    monetization=self.metrics['income'],paid=self.metrics['paid'],capex=self.metrics['capex'],
                    stolen=self.theft_out,shutdowns=len(self.shocks),resumes=list(self.resume),
                    kit=dict(self.entitlements),rounding_sixths=self.round_delta)


def transfer(attacker,target,t,window,qty=10,adult_limit=40):
    while window and window[0][0]<=t-DAY:window.popleft()
    immune=lambda f:f.immunity_start is not None and f.immunity_start<=t<f.immunity_start+DAY
    if (t<2*DAY or immune(attacker) or immune(target) or attacker.actions<3 or
        attacker.power()-attacker.background()<24 or not any(n['kind']=='support' and n['online'] for n in attacker.nodes)):
        return
    src=max((n for n in target.stores() if n['online']),key=lambda n:n['data'],default=None)
    dst=next((n for n in attacker.stores() if n['online'] and n['data']<100*n['level']),None)
    if not src or not dst:return
    limit=20 if t<7*DAY else adult_limit
    amount=min(qty,src['data'],100*dst['level']-dst['data'],limit-sum(n for _,n in window))
    if amount>0:
        src['data']-=amount;dst['data']+=amount
        target.theft_out+=amount;attacker.theft_in+=amount
        attacker.use(3)
        window.append((t,amount))
        assert sum(n for _,n in window)<=limit


def simulate(label,group=False,interval=12,wins=0,level=2,pct=25,jobpay=0,
             attack=False,crisis='',global_bill=False,strong=False,repeat=False,kit_buffer=120,
             auction_buyers=3,carry=False,transfer_debt=False,price_band=False,investor_value=False,
             start_percent=50,manual_bids=False,track_buyer_defaults=False,
             gateway_policy=None,opening_debt=0,return_day=2,batch_income=50,sell_surplus=False,
             same_target=False,solo=False,raid_interval=36,adult_limit=40,
             use_forecast=False,save_for_kit=False,observe_fleet=False,configure_kit_on_purchase=False):
    if manual_bids and not price_band:
        raise ValueError('Manual bidding requires a specified ceiling')
    if price_band and not transfer_debt:
        raise ValueError('Auction band requires liability transfer')
    if transfer_debt and not carry:
        raise ValueError('Transferred debt requires the accepted carry profile')
    names=['S','T','R','B','C'] if group else (['S','R','B','C'] if attack else ['S'])
    firms={n:Economy(n,interval,global_bill,carry) for n in names}
    buyers=[k for k in ('R','B','C') if k in firms]
    cases=[]
    windows={k:deque() for k in firms}
    first_due={}
    snap={}
    milestones=[]
    operating_history=[]
    def online_stores(f):
        return sum(n['online'] for n in f.stores())
    for f in firms.values():
        f.batch_income=batch_income
        f.same_target=same_target
        f.solo=solo
        f.configure_kit_on_purchase=configure_kit_on_purchase
    if opening_debt:
        assert gateway_policy and price_band
        for s in ('S','T') if group else ('S',):
            f=firms[s]
            if observe_fleet and s=='S':milestones.append((0,online_stores(f)))
            f.removed+=f.cash
            f.cash=f.external=0
            f.debt=f.metrics['billed']=opening_debt
            for n in f.nodes:n.update(online=False,remainder=2)
            f.raw_fee_units=6*opening_debt+sum(n['remainder'] for n in f.nodes)
            f.last_default=0
            f.shocks.append(dict(t=0,first=opening_debt,cash=0))
            f.block_until=return_day*DAY
            cases.append(dict(id=f'{s}:opening',name=s,start=0,shock=0,state='wait',deadline=0,price=0,leader=None))
    for t in range(90*DAY+1):
        for f in firms.values(): f.step(t)
        if group and t==24*DAY:
            for b in buyers:
                q=180000 if strong and b=='R' else 60000
                firms[b].cash+=q;firms[b].added+=q
        shockdays=[20,55] if repeat else [20]
        for s in (['S','T'] if group else ['S']):
            f=firms[s]
            if crisis and t in [(d-1)*DAY+2 for d in shockdays]:
                if observe_fleet and s=='S':milestones.append((t,online_stores(f)))
                f.removed+=f.cash;f.cash=0
                for n in f.stores():n['configured']=False;n['mode']='accumulate'
                f.block_until=t+DAY*(5 if crisis=='return' else 9)
                first_due[s]=t
            if s in first_due and f.debt:
                shock_t=first_due.pop(s)
                cases.append(dict(id=f'{s}:{t}',name=s,start=t,shock=shock_t,state='wait',
                                  deadline=t+7*DAY,price=0,leader=None))
        if track_buyer_defaults or gateway_policy:
            for b in firms if gateway_policy else buyers:
                buyer=firms[b]
                if buyer.shocks and buyer.shocks[-1]['t']==t and not any(
                        c['name']==b and c['state'] in ('wait','repay','lot','blocked','collect') for c in cases):
                    cases.append(dict(id=f'{b}:{t}',name=b,start=t,shock=t,state='wait',
                                      deadline=t+7*DAY,price=0,leader=None))
        for c in cases:
            f=firms[c['name']]
            if c['state'] in ('blocked','collect'):
                rounding=(sum(n['remainder'] for n in f.nodes)+5)//6
                can_sell=c['state']=='blocked' and c['choice']=='relist'
                if f.debt and t==c['next_sweep']:
                    limit=f.debt
                    if can_sell:limit=max(0,f.debt-max(0,(3*fleet_basis(f)//4-rounding)//2))
                    f.sweep_gateway(limit)
                    c['next_sweep']=t+DAY//2
                if not f.debt:c.update(state='paid',paid_tick=t)
                elif can_sell:
                    low,high=quote(fleet_basis(f),f.debt,f.debt+rounding,start_percent)
                    if 0<low<=high:c.update(state='repay',deadline=t)
            if c['state']=='wait' and crisis=='return' and t==f.block_until:
                c.update(state='repay',deadline=t+2*DAY)
            if c['state'] in ('wait','repay') and not f.debt:c['state']='paid'
            if c['state'] in ('wait','repay') and t==c['deadline']:
                c.update(state='lot',floor=f.debt,close=t+DAY)
                c['value']=sum({'gpu':1000,'storage':800,'support':500}[n['kind']]*n['level'] for n in f.nodes)+4*f.data()
                if transfer_debt:
                    c['assumed']=f.debt+(sum(n['accrued']+n['remainder'] for n in f.nodes)+5)//6
                if investor_value:
                    c['value']=fleet_basis(f)
                if price_band:
                    c['basis']=fleet_basis(f)
                    c['opening_debt']=f.debt
                    c['floor'],c['ceiling']=quote(c['basis'],f.debt,c['assumed'],start_percent)
                    c['reason']='no_participants'
                    if c['floor']>c['ceiling']:c['reason']='debt'
                    if gateway_policy and c['reason']=='debt':
                        c.update(state='blocked',blocked_at=t,next_sweep=t+DAY//2,
                                 choice=gateway_policy if c['name'] in ('S','T') else 'repay')
                        del c['close']
            if c['state']=='lot' and t in (c['close']-120,c['close']-72,c['close']-6):
                offers=[]
                for b in buyers[:auction_buyers]:
                    if b==c['name']:continue
                    a=firms[b]
                    valuation=int(c['value']*(.95 if strong and b=='R' else .60))-c.get('assumed',0)
                    budget=min(a.cash+a.reserve.get(c['id'],0),valuation)
                    if use_forecast:
                        # Escrow is already excluded from cash. Project outflows to each
                        # debt deadline without assuming future sales or speculative wins.
                        obligations=list(a.assumed_upkeep.values())
                        obligations += [(v['close']+6,v['assumed']) for v in cases
                                        if v['state']=='lot' and (v is c or v['leader']==b)]
                        horizon=max([t+6]+[due for due,_ in obligations])
                        fees=0
                        for n in a.nodes:
                            last_due=horizon-(horizon-n['origin'])%6
                            if last_due>t:
                                units=n['accrued']+n['remainder']
                                if n['online']:units+=(last_due-t)*a.fee(n)
                                fees+=units//6
                        budget=min(budget,a.cash+a.reserve.get(c['id'],0)-fees-sum(q for _,q in obligations))
                    if price_band:
                        budget=min(budget,c['ceiling'])
                        if c['reason']!='debt' and not a.debt:
                            if valuation>=c['floor']:c['reason']='cash'
                            elif c['reason']=='no_participants':c['reason']='valuation'
                    if not a.debt and budget>=c['floor']:
                        offers.append((budget,b))
                if manual_bids:
                    # Rotate arrivals between lots; each bidder voluntarily raises by up to 5% of the opening bid.
                    offset=cases.index(c)%len(buyers) if buyers else 0
                    offers.sort(key=lambda pair:(buyers.index(pair[1])-offset)%len(buyers))
                    for budget,b in offers:
                        if c['leader']==b:continue
                        amount=c['floor'] if c['leader'] is None else min(budget,c['price']+max(1,c['floor']//20))
                        place_bid(firms,c,b,amount,t)
                elif offers:
                    offers.sort(key=lambda x:(x[0],x[1]==c['leader'],(buyers.index(x[1])+cases.index(c))%len(buyers)),reverse=True)
                    cap,b=offers[0]
                    price=min(cap,max(c['floor'],offers[1][0]+1)) if len(offers)>1 else c['floor']
                    if price>c['price']:bid(firms,c,b,price)
            if c['state']=='lot' and t==c['close']:
                if c['leader']:
                    a=firms[c['leader']]
                    assert a.reserve.pop(c['id'])==c['price']>=c['floor']>=f.debt
                    if price_band:
                        assert c['price']<=c['ceiling']
                        c['reason']='sold'
                    if price_band or investor_value:change_owner(f,a,c['price'])
                    if transfer_debt:
                        f.cash+=c['price']
                    else:
                        f.cash+=c['price']-f.debt;f.metrics['paid']+=f.debt;f.debt=0
                    if carry:
                        units,charge=f.close_lot_remainders(f.nodes,transfer=transfer_debt)
                        c.update(closing_units=units,closing_charge=charge,closing_debt=f.debt)
                    if transfer_debt:
                        assert f.debt==c['assumed']
                        a.assumed_upkeep[c['id']]=(t+6,f.debt)
                        a.debt_received+=f.debt
                        f.debt_transferred+=f.debt
                        f.debt=0
                        c.update(closing_debt=0,debt_due=t+6,seller_proceeds=c['price'])
                    for n in f.nodes:
                        assert not n['accrued'] and not n['online']
                        a.serial+=1
                        n.update(origin=t,serial=a.serial,remainder=0)
                    a.nodes.extend(f.nodes);f.nodes=[]
                    f.entitlements[c['id']]=None
                    c['state']='sold'
                elif gateway_policy and 'blocked_at' in c:
                    c.update(state='collect',next_sweep=t+DAY//2)
                else:c['state']='no_bids'
        if save_for_kit and t and t%(DAY//2)==0:
            for f in firms.values():
                if not f.nodes and not f.debt and f.actions and any(v is None for v in f.entitlements.values()):
                    amount=min(f.external,max(0,1800+kit_buffer-f.cash))
                    if amount:
                        f.use()
                        f.external-=amount
                        f.cash+=amount
                        f.metrics['external_income']+=amount
        if t and t%(6*interval) in (1,4):
            # Alternate :10 and :40 across visits. One visit each interval.
            if t%(6*interval)==(1 if (t//(6*interval))%2==0 else 4):
                for f in firms.values():
                    if not any(c['name']==f.name and c['state']=='lot' for c in cases):
                        f.login(wins,level,pct,jobpay,True,kit_buffer)
                        if sell_surplus and t>=f.block_until and not f.debt and f.actions:
                            surplus=max(0,f.available_data()-f.data_price('storage'))
                            if surplus:
                                f.use();f.spend_data(surplus)
                                f.metrics['data_upgrades']-=surplus
                                f.cash+=4*surplus
                                f.corp_sale_income+=4*surplus
                                f.ordinary_sales+=surplus
        if attack and t%raid_interval==30%raid_interval:
            target=firms['T'] if group and (t//DAY)%2 else firms['S']
            transfer(firms[buyers[(t//raid_interval)%len(buyers)]],target,t,windows[target.name],adult_limit=adult_limit)
        if t%6==0:
            if observe_fleet:
                operating=online_stores(firms['S'])
                if not operating_history or operating_history[-1][1]!=operating:
                    operating_history.append((t,operating))
            cash=sum(f.cash+sum(f.reserve.values())+f.personal for f in firms.values())
            expected=sum(2500+f.added-f.removed+f.awards+f.metrics['income']+f.metrics['external_income']+
                         f.corp_sale_income-f.metrics['paid']-f.metrics['capex'] for f in firms.values())
            assert cash==expected,(label,t,cash,expected)
            assert sum(f.data() for f in firms.values())==sum(40+f.metrics['produced']-f.metrics['data_upgrades']-
                       f.metrics['burned']-f.ordinary_sales for f in firms.values())
            assert all(f.debt+sum(q for _,q in f.assumed_upkeep.values())==f.metrics['billed']-f.metrics['paid']+f.debt_received-f.debt_transferred and f.cash>=0 and 0<=f.actions<=20 for f in firms.values())
            assert sum(f.debt_received-f.debt_transferred for f in firms.values())==0
            if carry:
                for f in firms.values():
                    assert f.raw_fee_units+f.closing_roundup_units==6*f.metrics['billed']+sum(n['accrued']+n['remainder'] for n in f.nodes)
                    assert all(0<=n['remainder']<6 for n in f.nodes)
        days=(1,7,30,60,90) if gateway_policy else (30,90)
        if t%DAY==0 and t//DAY in days:
            snap[str(t//DAY)]={n:f.summary() for n,f in firms.items()}
            if gateway_policy:
                for n,f in firms.items():
                    snap[str(t//DAY)][n].update(gateway_paid=f.gateway_paid,produced=f.metrics['produced'],
                        burned=f.metrics['burned'],materials=f.metrics['data_upgrades'],ordinary_sales=f.ordinary_sales,
                        own_recent_output=f.last_positive is not None and f.last_positive>t-DAY,
                        basis=fleet_basis(f))
    extra=dict(operating_history=operating_history,pre_crisis=milestones) if observe_fleet else {}
    return dict(**extra,scenario=label,global_bill=global_bill,snapshots=snap,cases=cases,shocks={n:f.shocks for n,f in firms.items()},
                assumptions=dict(interval=interval,wins=wins,level=level,pct=pct,jobpay=jobpay,
                                 attack=attack,crisis=crisis,group=group,strong=strong,repeat=repeat,
                                 kit_buffer=kit_buffer,auction_buyers=auction_buyers))


def fixtures():
    # GPU bought :10, store :40. No other paid nodes in this isolated ledger.
    f=Economy('fixture')
    f.nodes=[]
    payments=[]
    for t in range(1,20):
        paid=f.metrics['paid']
        f.step(t)
        if f.metrics['paid']!=paid:payments.append([t*10,f.metrics['paid']-paid])
        if t==1:f.add('gpu')
        if t==4:f.add('storage')
        if t==10:f.nodes[0]['level']=2
    assert payments==[[70,6],[100,4],[130,9],[160,4],[190,12]]
    f=Economy('rounding')
    f.nodes=[]
    f.add('support')
    for t in range(1,145):
        f.nodes[0]['online']=t%6==1
        f.step(t)
    assert f.raw_fee_units==48 and f.metrics['billed']==0
    # A full kit with insufficient spendable cash even when the wallet has a bid reserve.
    def kit(cash,escrow):
        f=Economy('kit')
        f.nodes=[];f.cash=cash;f.external=0;f.entitlements={'sale':None};f.reserve={'other':escrow}
        f.login(0,1,0,0,False,0)
        built=bool(f.nodes)
        for t in range(1,7):f.step(t)
        return [built,f.debt,f.cash,len(f.shocks)]
    assert kit(1799,300)==[False,0,1799,0]
    assert kit(1800,300)==[True,10,0,1] and kit(1920,0)==[True,0,110,0]
    # Shared 24-hour rolling quota: several attackers cannot exceed the victim limit.
    victim=Economy('victim'); attackers=[Economy(str(i)) for i in range(3)]
    win=deque()
    def raid(t):
        victim.stores()[0]['data']=100
        for a in attackers:
            a.actions=20;a.stores()[0]['data']=0
            transfer(a,victim,t,win)
        return sum(x[1] for x in win)
    assert raid(2*DAY-1)==0 and raid(2*DAY)==20
    assert raid(7*DAY)==30 and raid(7*DAY+1)==40
    assert raid(8*DAY)==40
    return dict(bills_minutes_amount=payments,short_session_exact_cost=8,short_session_billed=0,
                kit1799=kit(1799,300),kit1800=kit(1800,300),kit1920=kit(1920,0))


def main():
    configs={'twice':{},'active':dict(interval=4),'raid1':dict(wins=1),'raid3':dict(wins=3,level=5),
        'treasury100':dict(wins=1,pct=0),'personal100':dict(wins=1,pct=100),
        'paywork':dict(wins=1,jobpay=100),'theft':dict(attack=True),
        'return':dict(attack=True,crisis='return'),'auction':dict(group=True,attack=True,crisis='sell',repeat=True),
        'deep':dict(group=True,attack=True,crisis='sell',repeat=True,strong=True),
        'alone':dict(group=True,attack=True,crisis='sell',repeat=True,auction_buyers=1),
        'exact':dict(group=True,attack=True,crisis='sell',repeat=True,auction_buyers=1,kit_buffer=0),
        'no_buyer':dict(group=True,attack=True,crisis='sell',repeat=True,auction_buyers=0)}
    out=ROOT/'outputs/all-economy-audit'
    out.mkdir(exist_ok=True)
    runs=[]
    for label,params in configs.items():
        for aggregate in (False,True):
            runs.append(simulate(label,global_bill=aggregate,**params))
    (out/'results.json').write_text(json.dumps(dict(formulas=verify_vectors(),fixtures=fixtures(),runs=runs),ensure_ascii=False,indent=2),encoding='utf-8')


if __name__=='__main__':main()
