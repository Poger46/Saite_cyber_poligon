"""Re-run the accepted tariff with corporate-data and auction scenarios, without overwriting historical reports."""
import json
from check_company_data_90d import main as company_scenarios
from check_monetization_rates import BASE, SCENARIOS, summarize
from audit_game_economy import ROOT, PROFILE, simulate, verify_vectors

def main():
    current = json.loads((ROOT.parents[1] / 'BACK/config/mvp-economy-r5.json').read_text('utf-8-sig'))
    assert current == PROFILE
    rate = current['data']['monetize_income_hour']
    groups = company_scenarios()
    company = {}
    for name, run in groups['runs'].items():
        company[name] = {key: run[key] for key in ('cash','stock','debt','first_off','approved','pending','income','upkeep','stolen','prices')}
        company[name]['purchases'] = len(run['buys'])
    market = {}
    scenarios = SCENARIOS | {'rich_buyer': SCENARIOS['two_sales'] | {'strong': True}}
    for name, scenario in scenarios.items():
        settings = BASE | dict(use_forecast=True, save_for_kit=True, observe_fleet=True,
                               configure_kit_on_purchase=True, batch_income=rate) | scenario
        result = simulate(name, **settings)
        lots = result['cases']
        for lot in lots:
            if lot['state'] == 'sold':
                assert lot['price'] + lot['assumed'] <= lot['basis'] * 3 // 4
                assert lot['debt_due'] == lot['close'] + 6
        winners = [lot['leader'] for lot in lots if lot['state'] == 'sold']
        market[name] = summarize(result) | {'lots': len(lots), 'sold': len(winners),
                                           'wins': {name: winners.count(name) for name in sorted(set(winners))}}
    return dict(profile=current['profile_id'],hours=2160,rate=rate,formulas=verify_vectors(),
                company=company,market=market)

if __name__ == '__main__':
    print(json.dumps(main(), ensure_ascii=True, indent=2))
