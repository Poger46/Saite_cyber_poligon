---
tags: [italon]
---

# Где работает Italon

| Что | Значение |
|---|---|
| Сайт | [italon.bloodraven.ru](https://italon.bloodraven.ru/) |
| Руководство игрока | [Инструкция на сайте](https://italon.bloodraven.ru/guide.html) доступна с экрана входа и из вкладки «Инструкции». Исходная заметка — [[Инструкция игрока — разведка, рейд и мини-игры]]. |
| Сервер приложения | `10.14.94.212` |
| Маршрут HTTPS | Внешний Traefik → Nginx на сервере приложения → Node.js на `127.0.0.1:8080` |
| Сервис и база | `cyber-mvp.service` и PostgreSQL `italon_cdata_8472b1a5243b` |
| Текущий релиз на сервере | `/opt/cyber-mvp/current` |
| Код опубликованного приложения | `/opt/cyber-mvp/releases/game_a458523a1471` · Git `a458523a1471` · опубликован 12 декабря 2026 года |
| Обновление страниц руководства | Поверх этой сборки опубликованы `index.html`, `guide.html` и `guide.css` из Git `05ba70b6fcb3`. Главная страница до изменения сохранена в `/var/backups/cyber-mvp/guide_05ba70b6fcb3/index.before.html`. Содержимое трёх файлов проверено по HTTPS через DNS и Traefik. |
| Предыдущая сборка | `/opt/cyber-mvp/releases/git_client_401_20261209210001` |
| Резервная копия базы перед переключением | `/var/backups/cyber-mvp/game_a458523a1471/before.dump` |
| Приёмка выпуска | 97 из 97 тестов на сервере. Миграции 019–025 проверены двумя последовательными прогонами на восстановленной базе. После публикации по DNS и через Traefik проверены TLS, готовность API, ответ 401 без входа и совпадение главной страницы, клиентского кода и страницы сегмента с Git. |
| Рабочая папка | `Документы/Полигон-сайт`: клиент в `FRONT`, сервер в `BACK`, документация в `DOCS` |
| Заметки проекта | В Git — `DOCS/Obsidian`. В рабочей папке для открытия в Obsidian — `Obsidian/Italon — новый сайт`. В основном хранилище — раздел `Italon — новый сайт`. |
| Архив проекта на сервере | Полный снимок Git, включая код и протокол выпуска. Идентификатор снимка даёт `readlink -f /opt/cyber-mvp/project-current`. Заметки находятся в `/opt/cyber-mvp/project-current/DOCS/Obsidian`, архив — в `/opt/cyber-mvp/project-current/project.tar.gz`. |
| Предыдущий клиент перед правкой сессий | `/var/backups/cyber-mvp/events-session.E4izxY` |
| Копия базы перед выпуском от 9 декабря | `/var/backups/cyber-mvp/git_48af31f9c3a0_20261209203018/before.dump` |
| Подробный план и критерии приёмки | `DOCS/specifications/ITALON_FUNCTIONAL_GAP_PLAN.md` и `DOCS/specifications/ACCEPTANCE_R5.md` в рабочем проекте |

[Проверить готовность приложения](https://italon.bloodraven.ru/api/v1/ready) · [[00 — Italon|К разделу Italon]]

Первая итерация опубликована 07.12.2026. При той выкладке использовался каталог `/opt/cyber-mvp/releases/wave1_8202011c3803`. После переключения по публичному HTTPS проверены страница входа с приглашением, `wave1: true` и готовность API. На момент проверки в новой базе 0 компаний. Предыдущая база `cyber_mvp` сохранена. Резервная копия и сведения для возврата находятся в `/var/backups/cyber-mvp/wave1_8202011c3803`.


- [[2026-12-10 — Italon сессии событий и сверка решений]]
