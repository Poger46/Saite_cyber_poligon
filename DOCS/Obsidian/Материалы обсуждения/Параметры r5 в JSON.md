# Параметры r5 в JSON

[[07 — Баланс, атаки и восстановление]]

```json
{
  "status": "accepted_for_mvp_implementation",
  "start": {
    "credits": 2500,
    "corporate_data": 40
  },
  "actions": {
    "capacity": 20,
    "regeneration_minutes": 15
  },
  "formula": {
    "a": 0.5,
    "b": 0.15,
    "p": 1.5,
    "q": 1.5,
    "r": 1,
    "s": 1
  },
  "servers": {
    "gpu": {
      "P": 1000,
      "A": 400,
      "B": 20,
      "K": 90,
      "M": 6,
      "purchase_data_base": 20
    },
    "storage": {
      "P": 800,
      "A": 320,
      "B": 15,
      "K": 100,
      "M": 4,
      "purchase_data_base": 20
    },
    "support": {
      "P": 500,
      "A": 200,
      "B": 10,
      "K": 4,
      "M": 2,
      "purchase_data_base": 10
    }
  },
  "data": {
    "production_hour": 5,
    "monetize_consumption_hour": 5,
    "monetize_income_hour": 45,
    "sale_price": 4,
    "auto_high": 60,
    "auto_low": 10,
    "manual_modes": [
      "accumulate",
      "monetize"
    ],
    "default_mode": "accumulate",
    "auto_configuration_action_cost": 1,
    "minimum_monetize_batch": 5,
    "theftable_modes": [
      "accumulate",
      "monetize",
      "auto"
    ],
    "auto_low_is_theft_protection": false,
    "theft_loot_type": "ordinary_corporate_data"
  },
  "external": {
    "production_hour": 10,
    "capacity": 120,
    "sale_price": 1
  },
  "pvp": {
    "new_corporation_no_economic_pvp_hours": 48,
    "novice_until_hours": 168,
    "novice_loss_rolling_24h": 20,
    "normal_loss_rolling_24h": 40,
    "transfer_max": 10,
    "shared_across_attackers": true,
    "protection_scope": "ordinary_corporate_data_transfers_both_directions",
    "story_documents_follow_doc_rules": true,
    "age_clock": "world_game_time",
    "quota_window_seconds": 86400,
    "corporation_age_immutable": true
  },
  "recovery": {
    "shutdown_first_unpaid_bill": true,
    "protection_hours": 24,
    "protection_once_per_world": true,
    "no_outgoing_economic_attacks_during_protection": true,
    "trigger": "first_positive_production_or_monetization_after_billing_shutdown_and_full_debt_payment",
    "no_deletion_of_assets": true
  },
  "caveats": [
    "Versioned domain configuration; application loader and migrations still required.",
    "Economic simulations are not proof of application acceptance."
  ],
  "profile_id": "mvp-economy-r5-2026-12-05",
  "accepted_date": "2026-12-05",
  "application_import_ready": false,
  "limits": {
    "backdoor_power": 2,
    "support_base_power": 5,
    "storage_base_power": 10,
    "gateway_power": 10,
    "gateway_base_load": 5
  },
  "upkeep_billing": {
    "period_game_minutes": 60,
    "anchor": "node_acquisition",
    "regular_invoice": "floor_with_exact_remainder_per_node_and_ownership",
    "sale_final_invoice": "ceil_sold_node_remainders_once_include_in_assumed_debt",
    "sale_proceeds": "full_winning_bid_to_seller",
    "sale_debt": "transfer_unpaid_lot_upkeep_to_buyer_pay_later",
    "bid_reserve": "winning_bid_only"
  }
}
```
