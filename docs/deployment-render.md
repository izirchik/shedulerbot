# Развёртывание CyTube Scheduler на Render

Пошаговая инструкция для ветки, которая уже содержит `render.yaml`, `.node-version` и динамический `/loader.js`.
Все команды выполняются из корня репозитория; секреты вводятся только в Environment Render и в репозиторий не попадают.

## 0. Что понадобится

- аккаунт Render (бесплатный подойдёт для проверки, но см. ограничения в конце);
- проект Supabase с PostgreSQL;
- отдельный аккаунт CyTube для бота (рекомендуется модератор, не владелец комнаты);
- репозиторий с этим кодом, доступный Render (GitHub/GitLab);
- заполненные значения: `DATABASE_URL`, `CYTUBE_HOST`, `CYTUBE_CHANNEL`, `CYTUBE_USER`, `CYTUBE_PASSWORD`.

## 1. Подготовьте код к первому деплою

1. Проверьте, что в репозитории есть `package-lock.json`, `render.yaml`, `.node-version` и `src/index.js`.
2. Убедитесь, что в индекс не попали локальные файлы IDE и `.env`:

```bash
git status
```

Если в списке есть `.env` — уберите его из коммита (он в `.gitignore`, но мог быть добавлен вручную).
Если в индекс попал `.idea/workspace.xml` (локальные пути и состояние редактора), уберите его:

```bash
git rm --cached .idea/workspace.xml
```

3. Закоммитьте и отправьте ветку в удалённый репозиторий:

```bash
git add .
git commit -m "deploy: подготовка к Render"
git push origin <ветка>
```

Дальше Render будет деплоить именно эту ветку.

## 2. Подготовьте PostgreSQL в Supabase

1. Создайте проект Supabase и дождитесь готовности БД.
2. Откройте **Connect → Session pooler** и скопируйте строку подключения вместе с паролем БД.
3. Используйте именно **Session pooler** (порт 5432). **Transaction pooler (6543) не подходит**: планировщик удерживает advisory lock на отдельном соединении, а transaction pooler не гарантирует его закрепление.
4. Таблицу `scheduled_events` и индекс приложение создаст само при старте — руками SQL выполнять не нужно.

## 3. Создайте сервис на Render

### Вариант A. Blueprint (рекомендуется)

1. Render Dashboard → **New → Blueprint**.
2. Подключите репозиторий и выберите нужную ветку.
3. Render найдёт `render.yaml` и предложит значения переменных, помеченных `sync: false`.
4. Введите секреты (минимум — `DATABASE_URL` и данные CyTube), остальные можно оставить пустыми.
5. Нажмите **Apply** и дождитесь первого деплоя.

Blueprint задаёт:

- `buildCommand: npm ci`, `startCommand: npm start`, runtime Node;
- `healthCheckPath: /state`;
- `NODE_ENV=production`;
- `PUBLIC_BASE_URL` не задаётся — приложение возьмёт адрес из `RENDER_EXTERNAL_URL`.

### Вариант B. Вручную

1. Render Dashboard → **New → Web Service**, подключите репозиторий.
2. Укажите: Runtime **Node**, Build Command `npm ci`, Start Command `npm start`, Health Check Path `/state`.
3. В **Environment** добавьте переменные из раздела 4.
4. **PORT не задавайте** — Render подставляет его сам.
5. Нажмите **Create Web Service**.

## 4. Переменные окружения

Обязательные:

| Переменная | Значение |
|---|---|
| `DATABASE_URL` | строка Supabase **Session pooler** |
| `CYTUBE_HOST` | например `https://tv.2ch.su` |
| `CYTUBE_CHANNEL` | имя комнаты |
| `CYTUBE_USER` | имя аккаунта бота |
| `CYTUBE_PASSWORD` | пароль бота |

Обычно нужны дополнительные:

| Переменная | Значение |
|---|---|
| `CYTUBE_CHANNEL_PASSWORD` | пароль закрытой комнаты, если есть |
| `CYTUBE_ORIGIN` | origin страницы комнаты; по умолчанию равен `CYTUBE_HOST` |
| `ADMIN_USER`, `ADMIN_PASSWORD` | включают Basic-админку на `/admin`; при одном значении без другого приложение не стартует |
| `CYTUBE_SOCKET_URL` | только если адрес Socket.IO нельзя получить через `socketconfig` |

Необязательные настройки планировщика и логов (`SCHEDULER_RETRY_DELAY_MS`, `MISFIRE_GRACE_SEC`, `MAX_UPCOMING_PER_USER`, `MAX_FUTURE_DAYS`, `LOG_LEVEL`, `DEBUG`, `TRACE`) имеют значения по умолчанию из `.env.example`.

Особенности:

- `PORT` подставляет Render.
- `PUBLIC_BASE_URL` можно не задавать: на Render берётся `RENDER_EXTERNAL_URL` (`https://<service>.onrender.com`). Явное значение нужно при своём домене.
- `NODE_ENV=production` включает проверки: `PUBLIC_BASE_URL` при включённой админке обязан быть HTTPS, а точные `DEBUG=1` и `TRACE=1` запрещены. Для диагностики используйте `DEBUG=bot,db` или `TRACE=bot,connector`.
- Секреты держите только в Environment Render. Не коммитьте `.env` и не вставляйте значения в документацию и логи.

## 5. Проверка первого деплоя

Дождитесь статуса **Live** и откройте **Logs**. Успешный старт содержит строки:

```text
[db] Подключение установлено, схема проверена
[db] Leader lock получен
[web] HTTP-сервер слушает порт
[bot] Бот вошёл в CyTube
[scheduler] Планировщик запущен
```

Затем проверьте HTTP-интерфейсы (подставьте свой адрес сервиса):

```bash
curl -i https://<service>.onrender.com/state
curl -i https://<service>.onrender.com/calendar/
curl -i https://<service>.onrender.com/loader.js
```

Ожидается:

- `/state` — HTTP 200, JSON. Поле `services.db` (и `registry.db`, если включён `DEBUG_REGISTRY`) равно `not_checked`: endpoint намеренно не обращается к PostgreSQL.
- `/calendar/` — HTTP 200, HTML календаря.
- `/loader.js` — HTTP 200, JavaScript с `calendarUrl` и именем бота.
- `/admin` — 401 (или запрос Basic), если заданы `ADMIN_USER`/`ADMIN_PASSWORD`; 404, если админка отключена.

Если в логах есть ошибка, см. раздел «Если не запускается».

## 6. Свой домен (необязательно)

1. Render → **Settings → Custom Domains**, добавьте домен и DNS-записи.
2. В Environment задайте `PUBLIC_BASE_URL=https://<ваш-домен>`.
3. Перезапустите сервис (**Manual Deploy → Deploy latest commit** или Restart).
4. Приложение пересчитает origin для Socket.IO, CSP `frame-ancestors` и адрес `loader.js`.

Без этого шага приложение продолжит считать публичным адресом `onrender.com`.

## 7. Обновления и перезапуски

- Каждый `git push` в подключённую ветку запускает новый деплой (Blueprint включает авто-деплой).
- Держите **один инстанс**. При пересечении деплоев новый процесс до 60 секунд ждёт освобождения leader-lock, затем завершается с ошибкой, если старый не остановился.
- При штатном завершении (`SIGTERM`) приложение останавливает планировщик, закрывает HTTP, бота и пул БД (таймаут 10 секунд).
- После аварийного падения незавершённые события `processing` при следующем старте переводятся в `failed` без автоматического повтора — это ожидаемое поведение, а не ошибка деплоя.

## 8. Если не запускается

| Симптом в логах / ответе | Причина и действие |
|---|---|
| `Не заданы обязательные переменные` | не хватает одной из обязательных переменных; список в том же логе |
| `HTTP Basic в production требует HTTPS в PUBLIC_BASE_URL` | задана админка, а публичный адрес не HTTPS |
| `DEBUG=1 и TRACE=1 запрещены в production` | уберите точные `DEBUG=1`/`TRACE=1` или замените списком модулей |
| Ошибка подключения к PostgreSQL | неверный `DATABASE_URL`, проект Supabase на паузе или используется transaction pooler вместо Session pooler |
| `Бот вошёл в CyTube` не появляется | проверьте `CYTUBE_HOST`, `CYTUBE_CHANNEL`, логин/пароль бота и пароль комнаты |
| `Leader-lock занят дольше отведённого окна ожидания` | рядом работает второй инстанс; оставьте один и перезапустите деплой |
| Socket.IO отклоняет соединение | `PUBLIC_BASE_URL` не совпадает с фактическим origin страницы; после смены домена перезапустите сервис |
| Встраивание в комнату не работает | `CYTUBE_ORIGIN` должен совпадать с origin комнаты (это отдельная проверка от `CYTUBE_HOST`) |
| Сервис «просыпается» с задержкой, события пропущены | бесплатный план Render засыпает без запросов и останавливает таймер; нужен always-on тариф или VPS |

## 9. Ограничения бесплатных тарифов

- **Render free** засыпает примерно через 15 минут без входящих запросов. Пока сервис спит, планировщик не работает, а события за пределами `MISFIRE_GRACE_SEC` получают `missed`. Для реального расписания нужен платный always-on инстанс или VPS.
- **Supabase free** приостанавливает проект при неактивности; первый запрос после паузы может быть медленным.
- Файловая система не используется для данных: всё состояние расписания хранится в PostgreSQL.

## 10. Что дальше

Деплой закрывает этап 6. Следующий этап — подключение комнаты (этап 7): в MOTD добавляется плейсхолдер `<div id="calendar"></div>`, в Channel JS или sequencer-модуле указывается `https://<домен>/loader.js`, затем проверяются чтение, PM-подтверждение и права в реальной комнате. Подробности — в `docs/development-steps.md`.
