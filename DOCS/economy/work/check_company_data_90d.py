"""Replay the first-wave warehouse and hourly invoices. All times are game hours."""
import argparse
import json
import math
from pathlib import Path
from statistics import median

ROOT = Path(__file__).resolve().parents[3]
PROFILE = json.loads((ROOT / "BACK/config/mvp-economy-r5.json").read_text("utf-8-sig"))
DATA = PROFILE["data"]
SERVERS = PROFILE["servers"]
HOURS = 90 * 24
BUY_AT = [0, 72, 240, 480, 720, 960, 1200]


def simulate(interval=3, absence=0, manual=False, low=None, raid=0,
             target=3, request_at=12, reserve_days=0, turnover=0):
    """Five seats; optional fresh recruits replace approved non-directors once a day."""
    low = DATA["auto_low"] if low is None else low
    cash, stock = PROFILE["start"]["credits"], PROFILE["start"]["corporate_data"]
    made = sold = stolen = used = equipment = prices = upkeep = debt = 0
    arrivals = []
    upgraded_seats = set()
    submitted = missed_entries = 0
    buys = []
    waits = []
    snapshots = {}
    first_off = None
    auto, selling = True, False
    fees = [SERVERS[k]["M"] for k in ("gpu", "storage")]
    support = SERVERS["support"]
    min_cash = cash
    for h in range(HOURS + 1):
        if h and first_off is None:
            if auto and stock >= DATA["auto_high"]:
                selling = True
            if auto and stock <= low:
                selling = False
            if auto and selling:
                packet = DATA["monetize_consumption_hour"]
                if stock >= packet:
                    stock -= packet
                    sold += packet
                    cash += DATA["monetize_income_hour"]
                    if stock <= low:
                        selling = False
            else:
                units = min(DATA["production_hour"], SERVERS["storage"]["K"] - stock)
                stock += units
                made += units
                if auto and stock >= DATA["auto_high"]:
                    selling = True
            # Every purchase in these scenarios occurs on an integer hour. Its first
            # invoice is one hour later. Supports precede the base pair on a tie.
            for _ in buys:
                if cash < support["M"]:
                    debt += support["M"]
                    first_off = h
                    break
                cash -= support["M"]
                upkeep += support["M"]
            if first_off is None:
                for fee in fees:
                    if cash < fee:
                        debt += fee
                        first_off = h
                    else:
                        cash -= fee
                        upkeep += fee
        # Delivered losses, in separate transfers of <=10, just after settlement.
        # Divide the daily total across fixed 6h windows after novice protection.
        if raid and first_off is None and h >= 192 and (h - 192) % 6 == 0:
            loss = min(raid // 4, stock)
            stock -= loss
            stolen += loss
        if h == request_at:
            arrivals.extend((h, seat) for seat in range(5))
            submitted += 5
        elif turnover and h > request_at and (h - request_at) % 24 == 0:
            eligible = sorted(upgraded_seats - {0})[:turnover]
            for seat in eligible:
                upgraded_seats.remove(seat)
                arrivals.append((h, seat))
            submitted += len(eligible)
            missed_entries += turnover - len(eligible)
        visit = h % interval == 0 and not (12 < h < 12 + absence)
        if visit and first_off is None:
            if manual and h == 12:
                auto = False
            if manual and h == 12 + absence:
                auto, selling = True, stock >= DATA["auto_high"]
            while arrivals and stock >= 10:
                stock -= 10
                used += 10
                filed, seat = arrivals.pop(0)
                waits.append(h - filed)
                upgraded_seats.add(seat)
            while len(buys) < target and h >= BUY_AT[len(buys)]:
                factor = 1 + PROFILE["formula"]["a"] * len(buys)
                cost = math.ceil(support["P"] * factor)
                units = math.ceil(support["purchase_data_base"] * factor)
                buffer = reserve_days * 24 * (sum(fees) + (len(buys) + 1) * support["M"])
                if cash < cost + buffer or stock < units:
                    break
                cash -= cost
                stock -= units
                prices += cost
                equipment += units
                buys.append(h)
        if h in (12, 12 + absence, 240, 720, 1440, HOURS):
            snapshots[h] = [cash, stock, len(waits), len(buys)]
        min_cash = min(min_cash, cash)
        assert 0 <= stock <= SERVERS["storage"]["K"] and cash >= 0
    income = sold // DATA["monetize_consumption_hour"] * DATA["monetize_income_hour"]
    assert PROFILE["start"]["corporate_data"] + made == stock + sold + stolen + used + equipment
    assert PROFILE["start"]["credits"] + income == cash + prices + upkeep
    assert len(waits) + len(arrivals) == submitted and len(buys) <= 7
    return dict(approved=len(waits), waits=waits, submitted=submitted,
                missed_entries=missed_entries, pending=len(arrivals), buys=buys,
                made=made, sold=sold, income=income, requests_data=used, equipment=equipment,
                stolen=stolen, prices=prices, upkeep=upkeep, cash=cash, stock=stock,
                debt=debt, first_off=first_off, min_cash=min_cash, snapshots=snapshots)


def main():
    cases = {
        "active": {}, "twice": dict(interval=12),
        "idle_auto": dict(interval=12, absence=168),
        "idle_manual": dict(interval=12, absence=168, manual=True),
        "idle_manual_10d": dict(interval=12, absence=240, manual=True),
        "idle_auto_10d": dict(interval=12, absence=240),
    }
    for target in (3, 5, 6, 7):
        for raid in (0, 20, 40):
            cases[f"supports{target}_loss{raid}"] = dict(interval=12, target=target, raid=raid)
    cases.update({
        "idle_manual_buffer": dict(interval=12, absence=168, manual=True, reserve_days=1),
        "five_loss20_buffer": dict(interval=12, target=5, raid=20, reserve_days=1),
        "two_loss40_buffer": dict(interval=12, target=2, raid=40, reserve_days=1),
    })
    for turnover, raid in [(1, 0), (3, 0), (4, 0), (1, 20), (2, 20)]:
        cases[f"recruits{turnover}_loss{raid}"] = dict(interval=12, turnover=turnover, raid=raid)
    results = {name: simulate(**params) for name, params in cases.items()}
    # Same 24 arrival phases for every threshold, including offline approvers.
    phase = {}
    for interval in (3, 12):
        for low in (10, 20, 30):
            last = [max(simulate(interval=interval, low=low, request_at=h)["waits"])
                    for h in range(1, 25)]
            phase[f"every{interval}_low{low}"] = dict(median_last=median(last),
                                                       max_last=max(last), hours=last)
    return {"runs": results, "arrival_phase": phase}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path)
    dest = parser.parse_args().out
    output = json.dumps(main(), indent=2, ensure_ascii=False)
    if dest:
        dest.write_text(output + "\n", encoding="utf-8")
    else:
        print(output)
