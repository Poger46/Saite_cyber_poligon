# Контрольные примеры r5 в JSON

[[07 — Баланс, атаки и восстановление]]

```json
{
  "profile_id": "mvp-economy-r5-2026-12-05",
  "cases": [
    {
      "type": "gpu",
      "owned_levels": [],
      "F": "1.00",
      "buy_credits": 1000,
      "buy_data": 20
    },
    {
      "type": "gpu",
      "owned_levels": [
        1
      ],
      "F": "1.50",
      "buy_credits": 1500,
      "buy_data": 30,
      "upgrade_from": 1,
      "upgrade_credits": 600,
      "upgrade_data": 30,
      "new_characteristic": 180,
      "new_hourly_upkeep": 12
    },
    {
      "type": "gpu",
      "owned_levels": [
        2
      ],
      "F": "1.65",
      "buy_credits": 1650,
      "buy_data": 33,
      "upgrade_from": 2,
      "upgrade_credits": 1867,
      "upgrade_data": 94,
      "new_characteristic": 270,
      "new_hourly_upkeep": 18
    },
    {
      "type": "gpu",
      "owned_levels": [
        1,
        1
      ],
      "F": "2.00",
      "buy_credits": 2000,
      "buy_data": 40,
      "upgrade_from": 1,
      "upgrade_credits": 800,
      "upgrade_data": 40,
      "new_characteristic": 180,
      "new_hourly_upkeep": 12
    },
    {
      "type": "gpu",
      "owned_levels": [
        2,
        1
      ],
      "F": "2.15",
      "buy_credits": 2150,
      "buy_data": 43,
      "upgrade_from": 2,
      "upgrade_credits": 2433,
      "upgrade_data": 122,
      "new_characteristic": 270,
      "new_hourly_upkeep": 18
    },
    {
      "type": "storage",
      "owned_levels": [],
      "F": "1.00",
      "buy_credits": 800,
      "buy_data": 20
    },
    {
      "type": "storage",
      "owned_levels": [
        1
      ],
      "F": "1.50",
      "buy_credits": 1200,
      "buy_data": 30,
      "upgrade_from": 1,
      "upgrade_credits": 480,
      "upgrade_data": 23,
      "new_characteristic": 200,
      "new_hourly_upkeep": 8
    },
    {
      "type": "storage",
      "owned_levels": [
        2
      ],
      "F": "1.65",
      "buy_credits": 1320,
      "buy_data": 33,
      "upgrade_from": 2,
      "upgrade_credits": 1494,
      "upgrade_data": 71,
      "new_characteristic": 300,
      "new_hourly_upkeep": 12
    },
    {
      "type": "storage",
      "owned_levels": [
        1,
        1
      ],
      "F": "2.00",
      "buy_credits": 1600,
      "buy_data": 40,
      "upgrade_from": 1,
      "upgrade_credits": 640,
      "upgrade_data": 30,
      "new_characteristic": 200,
      "new_hourly_upkeep": 8
    },
    {
      "type": "storage",
      "owned_levels": [
        2,
        1
      ],
      "F": "2.15",
      "buy_credits": 1720,
      "buy_data": 43,
      "upgrade_from": 2,
      "upgrade_credits": 1946,
      "upgrade_data": 92,
      "new_characteristic": 300,
      "new_hourly_upkeep": 12
    },
    {
      "type": "support",
      "owned_levels": [],
      "F": "1.00",
      "buy_credits": 500,
      "buy_data": 10
    },
    {
      "type": "support",
      "owned_levels": [
        1
      ],
      "F": "1.50",
      "buy_credits": 750,
      "buy_data": 15,
      "upgrade_from": 1,
      "upgrade_credits": 300,
      "upgrade_data": 15,
      "new_characteristic": 8,
      "new_hourly_upkeep": 4
    },
    {
      "type": "support",
      "owned_levels": [
        2
      ],
      "F": "1.65",
      "buy_credits": 825,
      "buy_data": 17,
      "upgrade_from": 2,
      "upgrade_credits": 934,
      "upgrade_data": 47,
      "new_characteristic": 12,
      "new_hourly_upkeep": 6
    },
    {
      "type": "support",
      "owned_levels": [
        1,
        1
      ],
      "F": "2.00",
      "buy_credits": 1000,
      "buy_data": 20,
      "upgrade_from": 1,
      "upgrade_credits": 400,
      "upgrade_data": 20,
      "new_characteristic": 8,
      "new_hourly_upkeep": 4
    },
    {
      "type": "support",
      "owned_levels": [
        2,
        1
      ],
      "F": "2.15",
      "buy_credits": 1075,
      "buy_data": 22,
      "upgrade_from": 2,
      "upgrade_credits": 1217,
      "upgrade_data": 61,
      "new_characteristic": 12,
      "new_hourly_upkeep": 6
    }
  ],
  "golden_attack": {
    "corporation_age_hours": 168,
    "start_credits": 2500,
    "target_difficulty": 2,
    "managed_company": true,
    "active_members": 2,
    "personal_rate_percent": 25,
    "personal_credit_delta": 150,
    "final_credits": 2990,
    "final_actions": 14,
    "final_external_data": 5,
    "final_corporate_data": 40,
    "duration_minutes": 9
  }
}
```
