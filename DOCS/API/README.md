# HTTP API первой волны

Базовый путь — `/api/v1`. Методы ниже соответствуют серверу при `CYBER_WAVE1=1`. Клиент передаёт JSON с заголовком `Content-Type: application/json`. Игрок использует `Authorization: Bearer <accessToken>`, организатор — `X-Operator-Token`. Идентификаторы объектов и ключи повторов имеют формат UUID. Денежные остатки клиент должен принимать как число или десятичную строку.

## Вход, профиль и события

| Метод и маршрут | Вход | Результат |
|---|---|---|
| GET `/health`, GET `/ready` | Без авторизации | Состояние приложения, для второго маршрута — результат проверки готовности |
| POST `/auth/register` | `username, password, displayName, invitationToken` | 201, сессия игрока, профиль и код восстановления |
| POST `/auth/login` | `username, password` | 200, сессия с `accessToken` |
| POST `/auth/password/reset` | `username, recoveryCode, newPassword` | Смена пароля, отзыв прежних сессий, новый код восстановления |
| POST `/auth/password/recovery-code` | Авторизация игрока | Новый код восстановления |
| POST `/auth/logout` | Авторизация игрока | Отзыв текущей сессии |
| GET `/me` | Авторизация игрока | `player, corporation, personalHoldings`, карта, события, при членстве — `wave` |
| POST `/session/presence` | `backgrounded` — логическое значение | Учёт активности сессии |
| POST `/events-ticket` | Авторизация игрока | 201, одноразовый `ticket` на 30 секунд |
| GET `/events?ticket=…` | Билет событий | Поток SSE, исходный снимок и последующие обновления |

## Организатор и корпорации

| Метод и маршрут | Данные и права |
|---|---|
| POST `/operator/wave1/companies` | Организатор. `name, idempotencyKey`. Возвращает 201 и компанию |
| POST `/operator/wave1/invitations` | Организатор. `corporationId, username, role`, необязательно `netrunner`. Возвращает 201 и токен регистрации |
| POST `/operator/wave1/netrunner` | Организатор. `corporationId, playerId, allowed`. Обновляет допуск действующего участника |
| POST `/corporations/invitations` | Руководитель приглашает существующего игрока по `playerName`. Возвращает 201 |
| POST `/corporations/invitations/{id}/accept`, `/decline`, `/cancel` | Приглашённый принимает или отклоняет приглашение. Директор или офицер приглашающей компании может его отменить |
| PATCH `/corporations/me/members/{playerId}` | Директор. `action` — `ROLE`, `TRANSFER_OWNER` или `REMOVE`. При смене роли передаётся `role` |
| PATCH `/corporations/members/{playerId}/payroll` | Директор или бухгалтер. Обязательна текущая `version`. Обновляемые поля — `hack_credit_pct, hack_data_pct, purchase_pay, upgrade_pay`. Только директор назначает `accountant` |

## Оборудование, перенос и личные данные

| Метод и маршрут | Действие |
|---|---|
| POST `/wave1/storage-mode` | `mode` принимает `accumulate`, `monetize`, `auto`. Ответ содержит текущее состояние первой волны |
| POST `/wave1/support` | Руководитель покупает узел поддержки, передавая `requestId`. Сервер проверяет место, действие и оплату |
| POST `/incidents` | `targetNodeId, version`. Запускает игровую разведку шлюза |
| POST `/wave1/training` | Команды рейда используют `action, version` из текущего состояния. Доступны `scan` (цель `gateway`), `play`, `move` (поле `node`), `decode`, `transfer` (поле `amount`, 1–10). Через `action: memory` приобретается личное улучшение |
| POST `/wave1/personal-data` | `storageId, requestId, operation, units` (1–100). `sell` продаёт рынку за 4 кредита/ед. и 1 действие, `give` бесплатно передаёт запас владельцу хранилища. Ответ содержит `storage_id, operation, units, credits` |
| POST `/corporations/me/leave` | Выбор для всего личного остатка на узле текущей компании. Возвращает `ok, corporationId, choice, sale`. При сохранении запаса `sale` равен `null`. Прежний вызов с `{}` сохраняет запас и возвращает `ok, corporationId` |

### Пример выкупа при выходе

Из `GET /me` клиент берёт `corporation.membershipId` и объём из `personalHoldings` текущей компании. Для одного подтверждения генерируется один `requestId`. Пример тела `POST /corporations/me/leave` с вымышленными UUID:

```json
{
  "membershipId": "12345678-0000-4000-8000-000000000001",
  "requestId": "12345678-0000-4000-8000-000000000002",
  "choice": "company_sale",
  "units": 4
}
```

В ответе `sale.operation` равен `company_sale`, `sale.units` — 4, `sale.credits` — 16. Для продажи рынку укажите `sell`, для выхода с сохранением запаса — `keep`. Повтор одного запроса после потери ответа возвращает прежний результат.

### Ошибки

Ответ об ошибке содержит `error.code` и `error.message`. При 400 проверьте типы и диапазоны полей, при 401 — сессию, при 403 — членство и полномочия. Для выхода `409 TREASURY_INSUFFICIENT` означает нехватку средств, `STOCK_CHANGED` — изменение остатка, `REQUEST_CONFLICT` — повтор ключа с другой командой. При конфликте остатка запросите свежий профиль и предложите подтвердить новый объём. Сохраняйте ключ для сетевого повтора прежнего подтверждения. Код `WAVE1_DEMO` означает, что операция из исходного сайта закрыта в профиле первой волны.

[Реализация маршрутов](../../BACK/src/server.mjs) · [операции с личными данными](../../BACK/src/personal-holdings.mjs) · [критерии приёмки](../Obsidian/Материалы%20обсуждения/Приёмка%20экономики%20и%20кражи%20r5.md).
