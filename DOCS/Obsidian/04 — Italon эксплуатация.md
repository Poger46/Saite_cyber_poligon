---
tags: [italon]
---

# Где работает Italon

| Что | Значение |
|---|---|
| Сайт | [italon.bloodraven.ru](https://italon.bloodraven.ru/) |
| Сервер приложения | `app.internal` |
| Маршрут HTTPS | Traefik `proxy.internal` → Nginx на сервере приложения → Node.js на `127.0.0.1:8080` |
| Сервис и база | `cyber-mvp.service` и PostgreSQL `italon_wave1_8202011c3803` |
| Текущий релиз на сервере | `/opt/cyber-mvp/current` |
| Локальные исходники для правок | `ChatGPT/cyber/implementation/main-site` |
| Подробный план и критерии приёмки | `docs/ITALON_FUNCTIONAL_GAP_PLAN.md` и `docs/ACCEPTANCE_R5.md` в рабочем проекте |

[Проверить готовность приложения](https://italon.bloodraven.ru/api/v1/ready) · [[00 — Italon|К разделу Italon]]

Первая итерация опубликована 07.12.2026. Активный каталог — `/opt/cyber-mvp/releases/wave1_8202011c3803`. После переключения по публичному HTTPS проверены страница входа с приглашением, `wave1: true` и готовность API. На момент проверки в новой базе 0 компаний. Предыдущая база `cyber_mvp` сохранена. Резервная копия и сведения для возврата находятся в `/var/backups/cyber-mvp/wave1_8202011c3803`.
