# GONKA.BLOG — multi-user admin handoff

Дата: 2026-12-05. Ветка: `admin-rbac`, worktree: `site-preview-admin-rbac`.

## Что сделано

- Вход в `admin.gonka.blog` теперь `логин + пароль`.
- Добавлены пользователи, роли, разделы и scoped-токены.
- Добавлена вкладка «Пользователи» (только для роли `admin`).
- Прометей — обычная запись `type: agent`; токен выдаётся на выбранные разделы и права.
- `projects.json` проверяется по группам: `slots`, `landings`, `trackers`, `bots`, `videos`.
- Сервер проверяет права на каждом API; скрытие вкладок — только UI.
- `GET /api/data` отдаёт только разрешённые файлы и группы.
- Пароли — scrypt; токены — sha256, показываются один раз.
- Старый одиночный пароль переносится в учётную запись `admin`.
- Старый пароль **отозван**: проверка входа с ним возвращает 401.

## Доступ администратора

- Логин: `admin`.
- Новый пароль: `~/.config/gonka-admin/initial-password.txt` (права `0600`).
- После входа сменить пароль через «Сменить пароль» на экране входа и удалить файл.
- Старые документы с паролем очищены в текущих файлах. Старое значение осталось в истории Git, но уже не работает.

## Как выдать доступ Прометею

1. Войти как `admin`.
2. Открыть «Пользователи».
3. Создать пользователя: логин `prometheus`, тип `agent`, роль `agent`, пароль не нужен.
4. Отметить разделы, например `landings` или `news`.
5. Для Прометея выданы `news` + `videos` и права `read`, `write`, `publish`. Другим агентам `publish` без необходимости не давать.
6. Нажать «Создать токен», скопировать его сразу — второй раз он не показывается.
7. Передать токен Прометею. Он использует `Authorization: Bearer <token>`.

## Проверки

- `npm test` — 24/24.
- `npm run test:rbac` — 23/23.
- `npm run check:bindings` — 0 ошибок.
- `npm run build` + `npm run verify:dist` — OK.
- Production smoke: admin login 200, `/api/me` 200; временный agent видел только `news`, не смог открыть `/api/users` (403); токен и пользователь удалены.

## Деплой и откат

- Задеплоено в `/var/www/gonka-blog-landing/source/tools/admin`.
- PM2: `admin-gonka-blog`, API version 8.
- Резервная копия до RBAC: `/var/www/gonka-blog-landing/backups/admin-pre-rbac-20261205T070539Z.tgz` (0600).
- Откат: остановить PM2, распаковать архив в `/var/www/gonka-blog-landing/source`, вернуть `.password-hash` и `.token` из архива, запустить PM2. Учесть, что `users.json` после отката старой версией игнорируется.

## Важно

- Production `source` не является git-репозиторием. Локальная ветка `admin-rbac` — источник правды для этих изменений.
- В main worktree `site-preview` изменения ещё не смержены; там лежат только правки документов без пароля.
- `users.json` и `.password-hash` не коммитить.
- Публикация (`/api/publish`) запускает сборку на сервере и публикует весь сайт. Прометею право `publish` выдано по решению владельца; он может менять только `news` и `videos`, но публикация глобальная.

## API v9: read-only preflight для агентов

`GET /api/preflight` требует право `publish` и возвращает: `currentRelease`, `rollbackTarget`,
`pendingChanges` (с `mine: true|false`), `foreignCount`, `safeToPublish`.
Агент больше не должен ждать подтверждения оператора или доступа к `/api/releases`.

Хелпер Прометея: `tools/agent/gonka_post.py` (`--preflight`, `--allow-foreign`).
Перед публикацией он сам вызывает preflight и блокируется, если есть чужие неопубликованные изменения.
