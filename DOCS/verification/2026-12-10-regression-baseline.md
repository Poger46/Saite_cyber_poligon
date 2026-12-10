# Проверки от 9–10 декабря 2026 года

Этот файл фиксирует проверки, которые реально выполнены. Черновики без прогона сюда не входят.

## 1. Состояние боевого сервера

Сервер `10.14.94.212`, сервис `cyber-mvp`, PostgreSQL 16.16, Traefik → Nginx → Node.js.

- Релиз в работе: `git_client_401_20261209210001`. Код совпадает с коммитом `48af31f` с точностью до путей импорта (`public/` вместо `FRONT/`). Версия с исправлениями из коммитов `a0b5db8` и `5539599` выложена на сервер в тот же релиз.
- Готовность `GET /api/v1/ready` возвращает `{"status":"ready"}` через `127.0.0.1:8080` и через Traefik (`10.14.94.157`).
- Публичный адрес `italon.bloodraven.ru` через WAF (`46.138.243.207`) с моей машины и с сервера не отвечает (код 000). Это проверено 10.12.2026. Traefik работает.
- Боевая база `italon_cdata_8472b1a5243b`: 42 таблицы, 5 игроков, 3 корпорации, 1 игровая сессия, 0 инцидентов.

## 2. Исправления, выложенные на сервер

| Изменение | Файл | Проверка |
|---|---|---|
| Обработчик ошибок основного пула БД | `BACK/src/db.mjs` | Тесты 95/95. Релиз `git_pool_err_20261209205427`, сервис активен |
| Логирование только внутренних ошибок | `BACK/src/server.mjs` | Запрос на `events-ticket` без токена возвращает 401 и не даёт новых строк в журнале |
| Выход на экран входа при 401 в SSE-билете, backoff до 60 с | `FRONT/app.js` | Новый `app.js` отдаётся через Traefik (4 совпадения маркера) |
| Ежедневный бэкап БД | `/usr/local/sbin/cyber-mvp-backup.sh`, таймер `cyber-mvp-backup.timer` 03:15 UTC | Тестовый дамп `italon_cdata_8472b1a5243b-20261209-205433.dump` проходит `pg_restore -l` |

## 3. Причина флуда 401 на `events-ticket`

- Источник: клиент `46.138.10.101` (Windows, Chrome 158, 45 471 ответ 401) и `10.14.94.223` (727 ответов 401).
- Механизм: сервер отзывает прежние сессии игрока при каждом входе (`BACK/src/server.mjs`, строка 164). Клиент при ошибке `events-ticket` повторял запрос каждые 3 с и не выходил на экран входа (`FRONT/app.js`, строки 760–774).
- Совпадение по базе: отзыв сессии `qa_chrome_dir_1207` в 15:41:18 7 декабря совпадает с началом потока 401 с `46.138.10.101`.
- Устранено изменениями из раздела 2.

## 4. Базовая регрессия торгов на копии боевой базы

Боевая база только читалась (`pg_dump`). Копия `qa_recovery_dc61be7038b2` восстановлена, на ней запущены сценарии, затем удалена. Код: релиз `git_client_401_20261209210001`.

| Набор | Итог | Проверки |
|---|---|---|
| `bids` | 14 PASS | Ставки, резерв, повтор, перебитие, квитанции |
| `recovery` | 11 PASS | Банкротство, торги, передача узлов, AT-74–AT-78 |

Ключевые проверки из этих наборов:

```
PASS AT-74 gateway sale, replay, payment, manual startup and full-hour balance
PASS AT-78 COMPLETE: both database lock orders, replay, public lot, expiry, recovery and protection
PASS auction eligibility, 7-day response, 48-hour recovery and no-bid expiry
PASS AU sale and inherited debt: 3 server IDs, 7 data with full buyer warehouse, 160 to seller, 10 due at +1h once
PASS AU outbid and concurrent bids: 200 -> 100 on remaining lot; 110 -> 115; one equal bid accepted; final 160
PASS same lot sold: stale 161 receives winner and final price 160; repeat leaves losing reserve at zero
PASS undelivered sold: attempted 161 absent before close; identical retry returns winner at 160
PASS concurrent first acceptance: one bid, one reserve 0 -> 100, treasury 250, free 150
PASS reconfirm upkeep: invoice 6, free 149 -> 143, cash 244; duplicate confirmation reserves 101 once
```

## 5. Не выполнено

- **Пять наборов оборудования** (`equipment-lot`, `unsold-equipment`, `equipment-buyer-default`, `equipment-relot`, `unsold-variations`) не запущены. Они публикуют лоты через браузер, а на сервере браузера нет. Нужно либо установить Chromium, либо подключить внешний мост `WAVE1_TWO_TAB_BRIDGE`.
- **`equipment-raid`** не запущен. В скрипте был указан неверный набор `equipment-raid`; правильные наборы — `equipment` и `raid`.
- Изменения в торгах (выделение `transferNode`) ещё не делались, поэтому регрессия на изменённом коде не выполнялась.

## 6. Журналы на сервере

`/var/backups/cyber-mvp/regress_dc61be7038b2/` (логи наборов, дамп боевой базы `source.dump`). Дамп сохранён как источник для повтора.
