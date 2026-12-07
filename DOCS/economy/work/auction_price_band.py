"""Credit cost basis for auctions selling a company's entire paid fleet."""
from stress_repeat_auctions import bid


def place_bid(firms, lot, name, amount, tick):
    """Apply one ordered corporate bid; funds in other reserves are unavailable."""
    if (lot['state']!='lot' or tick>=lot['close'] or name==lot['name'] or name not in firms
            or type(amount) is not int or amount<=0 or amount>lot['ceiling']):
        return False
    previous=lot['leader']
    if not bid(firms,lot,name,amount):
        return False
    lot.setdefault('bids',[]).append(dict(t=tick,buyer=name,price=amount,previous=previous))
    return True

def quote(basis, opening_debt, transferred_debt, start_percent=50):
    assert 0 <= opening_debt <= transferred_debt and basis >= 0
    assert 0 <= start_percent <= 75
    return max(opening_debt, basis*start_percent//100-transferred_debt), 3*basis//4-transferred_debt


def fleet_basis(firm):
    return firm.metrics['capex']-firm.capex_at_sale+firm.acquired_basis


def change_owner(seller, buyer, price):
    seller.capex_at_sale=seller.metrics['capex']
    seller.acquired_basis=0
    seller.unpaid_acquisition=0
    buyer.acquired_basis+=price
