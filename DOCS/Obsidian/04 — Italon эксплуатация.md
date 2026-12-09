---
tags: [italon]
---

# Где работает Italon

| Что | Значение |
|---|---|
| Сайт | [italon.bloodraven.ru](https://italon.bloodraven.ru/) |
| Сервер приложения | `10.14.94.212` |
| Маршрут HTTPS | Внешний Traefik → Nginx на сервере приложения → Node.js на `127.0.0.1:8080` |
| Сервис и база | `cyber-mvp.service` и PostgreSQL `italon_wave1_8202011c3803` |
| Текущий релиз на сервере | `/opt/cyber-mvp/current` |
| Код опубликованного приложения | `48af31f` · `/opt/cyber-mvp/releases/git_48af31f9c3a0_20261209203018` |
| Рабочая папка | `Документы/Полигон-сайт`: клиент в `FRONT`, сервер в `BACK`, документация в `DOCS` |
| Заметки проекта | В Git — `DOCS/Obsidian`. В рабочей папке для открытия в Obsidian — `Obsidian/Italon — новый сайт`. В основном хранилище — раздел `Italon — новый сайт`. |
| Документы опубликованной версии | На сервере — `/opt/cyber-mvp/project-current/DOCS/Obsidian`, полный архив — `/opt/cyber-mvp/project-current/project.tar.gz`. |
| Резервная копия перед выпуском | `/var/backups/cyber-mvp/git_48af31f9c3a0_20261209203018/before.dump` |
| Подробный план и критерии приёмки | `DOCS/specifications/ITALON_FUNCTIONAL_GAP_PLAN.md` и `DOCS/specifications/ACCEPTANCE_R5.md` в рабочем проекте |

[Проверить готовность приложения](https://italon.bloodraven.ru/api/v1/ready) · [[00 — Italon|К разделу Italon]]

Первая итерация опубликована 07.12.2026. При той выкладке использовался каталог `/opt/cyber-mvp/releases/wave1_8202011c3803`. После переключения по публичному HTTPS проверены страница входа с приглашением, `wave1: true` и готовность API. На момент проверки в новой базе 0 компаний. Предыдущая база `cyber_mvp` сохранена. Резервная копия и сведения для возврата находятся в `/var/backups/cyber-mvp/wave1_8202011c3803`.
