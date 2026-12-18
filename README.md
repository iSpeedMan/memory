# Metro Memory

Многопользовательская браузерная игра на память карточек с реальным временем. Построена на Node.js, Express, Socket.IO и SQLite/MySQL (MariaDB). Дизайн в стиле тёмного Metro UI.

---

## Описание игры

Metro Memory — классическая игра «Найди пару» в онлайн-режиме. На поле расположены перевёрнутые карточки, за которыми скрыты пары эмодзи (или изображений). Игроки ходят по очереди, открывая по два карточки за раз: совпадение засчитывается как очко и оставляет карты открытыми, а несовпадение закрывает их и передаёт ход. Побеждает тот, кто набрал больше очков.

Поддерживаются поля 4×4, 6×6 и 8×8.

---

## Основные возможности

### Многопользовательская игра (PvP)
- Создание публичных и приватных комнат
- Список открытых комнат в лобби в реальном времени
- Поиск комнат по названию, автору или категории

### Режим зрителя
- Любой игрок может войти в идущую публичную партию как зритель в реальном времени

### Игра против бота
- Четыре уровня сложности: Лёгкий / Средний / Сложный / Грандмастер
- Бот запоминает расположение карточек на высоких уровнях
- Защита от спама: нельзя одновременно создавать много партий с ботом

### Локальная игра
- Режим игры на одном устройстве (без сервера): два игрока за одним экраном или одиночный режим

### Система подсказок
- В игре доступны power-up: «Открыть одну карту», «Открыть пару», «Пропустить ход»
- Ограниченное число использований за партию, настраивается администратором

### Система комбо
Каждый раз, когда игрок находит пары подряд, множитель очков растёт (базовые очки × множитель):

| Совпадений подряд | Множитель | Очков за пару |
|:-:|:-:|:-:|
| 1 | ×1 | 2 |
| 2 | ×1.5 | 3 |
| 3 | ×2 | 4 |
| 4 | ×2.5 | 5 |
| 5+ | ×3 | 6 |

### Система возврата в игру (Rejoin)
- Комната остаётся живой **10 минут** после отключения
- Отключившийся игрок может вернуться и продолжить партию

### Таблица лидеров
- Глобальный и по-категорийный рейтинг, обновляется через WebSocket
- Кэш 30 секунд (двухуровневый: L1 память + L2 Redis при наличии)

### Друзья и личные сообщения
- Система друзей: запросы, список, онлайн-статус
- Личные сообщения (DM) между игроками в реальном времени
- Приглашение друга в приватную комнату напрямую из лобби

### Профиль игрока
- Настройка аватара (эмодзи), email, темы и языка интерфейса
- История матчей, статистика побед/ничьих/поражений
- Расширенная статистика: лучшее комбо, любимая категория, winrate по каждой категории
- Любимые карточки: какие пары игрок открывал чаще всего

### Ежедневные квесты
- 3 миссии в день (по часовому поясу сервера): сыграть партии, победить, собрать серию комбо
- Прогресс копится автоматически по итогам завершённых партий (с ботом и PvP)
- Награда в Memcoinах забирается кнопкой в информационной модалке (🎯 бейдж на кнопке)
- Двойное начисление исключено атомарным переводом флага claimed

### Система достижений
- Достижения за игровые события (серия побед, комбо и т.д.)
- Toast-уведомления в момент разблокировки

### Безопасность
- CSRF-защита: токен на базе сессии, проверяется на всех POST/PUT/DELETE запросах
- Content Security Policy (через Helmet): скрипты и CSS-файлы — только `'self'`; инлайновые `style`-атрибуты разрешены отдельно через `style-src-attr` (нужны для динамических цветов игроков)
- Rate limiting на HTTP, WebSocket-события и кулдауны — через Redis (общий для всех инстансов) с автоматическим fallback в память
- Санитизация аватара с блокировкой управляющих unicode-символов
- Цензура чата с системой предупреждений и TTL-кэшем состояния
- TLS-проверка SMTP-сертификата включена по умолчанию (отключается через `MAIL_TLS_REJECT_UNAUTHORIZED=false`)
- Request-ID корреляция в логах (заголовок `X-Request-Id`)
- Swagger (`/api/docs`) по умолчанию доступен только с приватных («серых») IP и только администратору

### Интернационализация
- Два языка: русский и английский
- Авто-определение по настройкам браузера
- Переведено всё: интерфейс, подсказки (title/aria), формы, админ-панель, офлайн-страница,
  ошибки API (в зависимости от языка запроса), письма сброса пароля (по языку получателя)
- Динамические данные из БД (категории, звания, товары магазина, достижения, квесты) —
  двуязычные: словарь перекрывает значение из БД, для админских записей работает фолбэк
- Смена языка в профиле перерисовывает интерфейс без перезагрузки страницы

### API-документация
- Swagger UI доступен по адресу `/api/docs`
- JSON-спецификация OpenAPI 3.0 — `/api/docs.json`

---

## Технический стек

| Уровень | Технология |
|---|---|
| Среда выполнения | Node.js 20+ |
| Веб-фреймворк | Express 5 |
| Реальное время | Socket.IO |
| База данных | SQLite для разработки или MySQL/MariaDB (обязательно для production) |
| Кэш (опционально) | Redis (сессии, API-кэш, leaderboard, чат, rate-limit, флаги «в игре») |
| Фронтенд | Vanilla JS + CSS, сборка через esbuild |
| Сессии | `express-session` + SQLite на постоянном томе / Redis |
| Авторизация | bcrypt (хеширование паролей) |
| Логирование | pino + pino-pretty |
| API-документация | Swagger UI (swagger-jsdoc + swagger-ui-express) |
| Тесты | Jest + supertest |
| Сервис (Alpine) | OpenRC + supervise-daemon (`scripts/memory.initd`) |

---

## Структура проекта

```
├── server.js                   Точка входа, HTTP-сервер + Socket.IO
├── app.js                      Express-приложение, middleware, роуты, кэш статики
├── conf.js                     Конфигурация из переменных окружения
├── db.js                       Подключение к БД (SQLite / MySQL), схема таблиц
├── docs/
│   ├── swagger.js              OpenAPI 3.0 спецификация (смонтирована на /api/docs)
├── scripts/
│   ├── build.js                Продакшн-сборка: бандл JS + минификация CSS
│   ├── backup.js               Резервное копирование (SQLite/MySQL)
│   ├── memory.initd            OpenRC-сервис (Alpine Linux)
│   ├── memory.confd            Настройки сервиса (ulimit и т.п.)
│   └── migrate-sqlite-to-mysql.js  Миграция данных SQLite -> MariaDB
├── dist/                       Результат сборки (24 файла → 1 бандл, создаётся npm run build)
├── config/
│   └── profanity.js            Список слов для цензуры чата
├── routes/
│   ├── auth.js                 Логин, регистрация, сессия, сброс пароля
│   ├── categories.js           Список категорий, предложение пользователем
│   ├── dailyReward.js          Ежедневный бонус (вход за монеты)
│   ├── friends.js              API дружбы
│   ├── leaderboard.js          Таблица лидеров
│   ├── shop.js                 Магазин косметики (каталог, покупка, экипировка)
│   ├── userProfile.js          Данные профиля
│   ├── announcements.js        Объявления и получение монет
│   ├── quests.js               Ежедневные квесты (прогресс и получение награды)
│   └── admin/
│       ├── index.js            Роутер администратора
│       ├── users.js            CRUD пользователей
│       ├── categories.js       CRUD категорий
│       ├── shop.js             CRUD товаров магазина (admin)
│       ├── stats.js            Статистика сервера
│       └── coins.js            Управление монетами
├── websocket/
│   ├── index.js                Обработчик подключений Socket.IO
│   ├── gameHandlers.js         Фасад — реэкспортирует всё из handlers/* и state/*
│   ├── chatHandlers.js         Чат, цензура, история (TTL-кэш в памяти + Redis)
│   ├── handlers/
│   │   ├── room.js             Создание комнат (PvP + бот), присоединение, зритель
│   │   ├── game.js             Ход карточкой, система подсказок
│   │   ├── disconnect.js       Отключение, rejoin, выход из rejoin-комнаты
│   │   ├── lobby.js            Комнаты, кэш списка пользователей
│   │   ├── friends.js          WebSocket-события дружбы
│   │   ├── leaderboard.js      WebSocket-события лидерборда
│   │   └── dm.js               Личные сообщения
│   └── state/
│       ├── roomState.js        Разделяемое состояние: cooldown-карты, rejoin, хелперы
│       └── connections.js      Состояние подключений, serverInfo, announcements
├── services/
│   ├── redis.js                Redis-клиент с graceful fallback (in-memory)
│   ├── gameLogic.js            Логика переворота карт, очки, комбо
│   ├── roomManager.js          Хранилище комнат в памяти
│   ├── gameHistory.js          Запись и чтение истории игр
│   ├── leaderboardService.js   Формирование таблицы рейтинга с кэшем
│   ├── botLogic.js             ИИ бота
│   ├── botTracker.js           Ограничение партий с ботом (Redis Hash)
│   ├── achievementService.js   Система достижений
│   ├── achievementRewards.js   Награды за достижения (настройки admin, persistent)
│   ├── questsService.js        Ежедневные квесты (прогресс, награды, апсерт по дате)
│   ├── coinsService.js         Внутренняя валюта
│   ├── shopService.js          Магазин: товары, инвентарь, экипировка, кэш косметики
│   ├── uploadService.js        Загрузка изображений (категории, фон магазина)
│   ├── persistentStorage.js    Запись пользовательских данных на постоянный том
│   ├── backupScheduler.js      Планировщик автоматических резервных копий
│   ├── rematchService.js       Предложения реванша после партии
│   ├── hintSettings.js         Настройки подсказок (admin, persistent)
│   ├── dmService.js            Личные сообщения (хранение и доставка)
│   ├── friendsService.js       Бизнес-логика дружбы
│   ├── friendNotifier.js       Уведомления о событиях дружбы
│   ├── adminService.js         Создание первого администратора
│   └── mailService.js          Отправка email (сброс пароля)
├── middleware/
│   ├── auth.js                 Проверка авторизации и прав администратора
│   ├── apiCache.js             Двухуровневый HTTP API-кэш (L1 память + L2 Redis)
│   ├── csrf.js                 CSRF-защита (токен на базе сессии)
│   ├── rateLimit.js            Rate limiting для HTTP-запросов
│   └── wsRateLimit.js          Rate limiting для WebSocket-событий
├── utils/
│   ├── helpers.js              escHtml, cleanRoomData, localDateString, isPrivateIp
│   ├── rateStore.js            Redis-backed rate-limit/cooldown-стор (fallback в память)
│   └── logger.js               Настроенный pino-логгер
└── public/                     Исходные файлы (для разработки)
    ├── index.html              Оболочка одностраничного приложения
    ├── css/style.css           Все стили (67 KB → 48 KB минифицированных)
    ├── sw.js                   Service Worker v9 (PWA, умные стратегии кэша)
    ├── manifest.json           PWA-манифест
    ├── locales/
    │   ├── ru.js               Переводы (русский)
    │   └── en.js               Переводы (английский)
    └── js/
        ├── utils.js            Утилиты, fetch-перехватчик CSRF, модальный стек
        ├── i18n.js             Движок интернационализации
        ├── auth.js             UI логина, регистрации, CSRF-токен
        ├── audio.js            Звуковые эффекты
        ├── file-picker.js      Drag-and-drop загрузка изображений
        ├── game.js             Рендер доски, эффекты комбо, rejoin
        ├── hints.js            Power-up система (подсказки в игре)
        ├── local-game.js       Локальная игра (без сервера)
        ├── lobby-rooms.js      Список комнат, виртуальный скролл
        ├── lobby-profile.js    Профиль, история матчей, достижения
        ├── lobby-leaderboard.js Таблица лидеров
        ├── lobby-chat.js       Чат лобби (event delegation, append)
        ├── lobby-bot.js        Создание игры с ботом
        ├── lobby-friends.js    Система друзей и DM
        ├── lobby-shop.js       Магазин косметики (лобби)
        ├── lobby-suggest.js    Предложение пользовательских категорий
        ├── admin.js            Административная панель
        ├── admin-stats.js      Статистика сервера (admin)
        ├── admin-categories.js CRUD категорий (admin)
        ├── admin-users.js      CRUD пользователей (admin)
        ├── admin-custom-cats.js Модерация предложенных категорий (admin)
        └── admin-shop.js       CRUD магазина (admin)
```

---

## Установка и запуск

### Требования
- Node.js 20 или новее

### Установка зависимостей

```bash
npm install
```

### Конфигурация

Задайте переменные окружения (или создайте `.env`):

```env
PORT=5000
MEMORY_DB_TYPE=sqlite
SESSION_SECRET=замените_на_длинный_случайный_секрет
```

Для MySQL дополнительно: `MYSQL_HOST`, `MYSQL_USER`, `MYSQL_PASSWORD`, `MYSQL_DATABASE`.

| Переменная | По умолчанию | Описание |
|---|---|---|
| `PORT` | `5000` | Порт сервера |
| `NODE_ENV` | `development` | `production` включает secure cookies (требует HTTPS) |
| `MEMORY_DB_TYPE` | `sqlite` | Тип БД: `sqlite` или `mysql` (MariaDB) |
| `MYSQL_HOST/PORT/USER/PASSWORD/DATABASE` | — | Подключение к MariaDB (обязательно в production) |
| `PERSISTENT_DATA_DIR` | — | Абсолютный путь смонтированного постоянного тома; обязателен в production |
| `SQLITE_FILENAME` | `database.sqlite` | Имя файла SQLite |
| `SESSION_SECRET` | случайный | Секрет сессий (задайте своё!) |
| `BCRYPT_ROUNDS` | `10` | Число раундов bcrypt при хешировании паролей (production: 10–15) |
| `APP_TIMEZONE` | системный | Часовой пояс для daily-бонусов (например `Europe/Moscow`) |
| `REDIS_URL` | — | URL Redis (опционально, см. REDIS.md) |
| `BASE_URL` | авто | Внешний URL (для CORS Socket.IO и email-ссылок) |
| `SWAGGER_ALLOWED_IPS` | серые IP | Список IP для Swagger; не задан = только приватные IP; `*` = всем |
| `FIRST_ADMIN_USERNAME` | `admin` | Логин первого администратора |
| `FIRST_ADMIN_PASSWORD` | `admin123` (только dev) | Пароль первого администратора |
| `MAIL_HOST` | — | SMTP-хост (для сброса пароля) |
| `MAIL_PORT` | `587` | SMTP-порт |
| `MAIL_USER` | — | SMTP логин |
| `MAIL_PASS` | — | SMTP пароль |
| `MAIL_FROM` | — | Адрес отправителя email |
| `MAIL_TLS_REJECT_UNAUTHORIZED` | `true` | Проверять TLS-сертификат SMTP-сервера (`false` только в dev) |

Production-развёртывание на одном внешнем инстансе, подключение постоянного тома,
автоматические backup и восстановление описаны в
[`docs/production-single-instance.md`](docs/production-single-instance.md).

### Запуск как сервис (Alpine Linux / OpenRC)

Приложение поставляется с готовым сервисом (`scripts/memory.initd`):

```sh
# отдельный непривилегированный пользователь
adduser -S -H -s /sbin/nologin memory
chown -R memory:memory /var/www/memory

# сервис
cp scripts/memory.initd /etc/init.d/memory && chmod +x /etc/init.d/memory
cp scripts/memory.confd /etc/conf.d/memory
mkdir -p /var/log/memory && chown memory:memory /var/log/memory

rc-service memory start      # запуск (supervise-daemon перезапустит при падении)
rc-update add memory default # автозапуск при загрузке
```

Логи уходят в syslog (busybox syslogd) с меткой `metro-memory`:

| Поток | Facility | Файл |
|---|---|---|
| stdout приложения | `local1.info` | `/var/log/memory.log` |
| stderr приложения | `local2.err` | `/var/log/memory-error.log` |

Маршрутизация — `/etc/syslog.conf`, ротация — встроенная у syslogd
(`/etc/conf.d/syslog`: `SYSLOGD_OPTS="-t -s 10240 -b 7"` — файл ротируется
при достижении 10 МБ, хранятся 7 предыдущих: `memory.log.0 … memory.log.6`).
Системный журнал `/var/log/messages` от строк приложения освобождён
(`local1.none;local2.none`).

Полезные команды:

```sh
tail -f /var/log/memory.log              # живой журнал приложения
grep metro-memory /var/log/messages      # аудит рестартов службы
rc-service memory restart                # перезапуск
```

Лимит открытых файлов задаётся в `/etc/conf.d/memory` (`rc_ulimit="-n 16384"`).

### Миграция SQLite → MariaDB

```sh
# 1. Настроить в .env: MEMORY_DB_TYPE=mysql и MYSQL_* (см. выше), остановить приложение
# 2. Создать БД и пользователя:
mariadb -e "CREATE DATABASE IF NOT EXISTS memorydb CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
            CREATE USER IF NOT EXISTS 'memory'@'localhost' IDENTIFIED BY 'пароль';
            GRANT ALL ON memorydb.* TO 'memory'@'localhost'; FLUSH PRIVILEGES;"
# 3. Перенести данные (SQLite-файл остаётся нетронутым):
MEMORY_DB_TYPE=mysql node scripts/migrate-sqlite-to-mysql.js [database.sqlite]
# 4. Запустить приложение — оно теперь работает на MariaDB
```

### Запуск (режим разработки)

```bash
node server.js
```

Откройте `http://localhost:5000` в браузере. В режиме разработки файлы отдаются напрямую из `public/`.

### API-документация (Swagger)

После запуска сервера Swagger UI доступен по адресу:

```
http://localhost:5000/api/docs
```

JSON-спецификация OpenAPI 3.0:

```
http://localhost:5000/api/docs.json
```

### Продакшн-сборка

Собирает 24 файла (2 словаря локалей + 22 JS-модуля) в один минифицированный бандл и минифицирует CSS:

```bash
npm run build
node server.js
```

После сборки приложение автоматически переключается на `dist/` (кэш-заголовки `immutable` для хэшированных файлов).

| | До сборки | После сборки |
|---|---|---|
| JS HTTP-запросов | 25 | 2 |
| JS размер | 217 KB | 172 KB |
| CSS размер | 67 KB | 48 KB |

### Горизонтальное масштабирование

Подготовлено для запуска нескольких инстансов за nginx (см. `nginx-metro-memory.conf`):

- Socket.IO использует Redis-адаптер (`@socket.io/redis-adapter`) — события доставляются между инстансами.
- Сессии хранятся в Redis (`connect-redis`).
- Rate limiting (HTTP и WebSocket), кулдауны комнат, троттлинг кликов, флаги «игрок в игре» и история чата — в Redis (общие для инстансов), при недоступности Redis — автоматический fallback в память процесса.
- nginx настроен на `ip_hash` (sticky-сессии): игрок всегда попадает на инстанс, где живёт его WebSocket-соединение.

Чтобы добавить второй инстанс:
1. Запустите ещё один процесс с другим портом (например `PORT=8001`).
2. Раскомментируйте `server 127.0.0.1:8001;` в `upstream metro_memory` и перечитайте конфиг (`nginx -s reload`).

Ограничение: активные партии (`rooms`) хранятся в памяти процесса, а не в Redis —
игроки одной комнаты должны попадать на один инстанс (обеспечивается `ip_hash`).
Полное распределение состояния комнат — отдельная итерация разработки.

### Nginx

Разместите `nginx-metro-memory.conf` в `/etc/nginx/sites-enabled/` или `/etc/nginx/conf.d/`.

В `/etc/nginx/nginx.conf` (блок `http`) добавьте зоны rate limiting:

```nginx
limit_req_zone $binary_remote_addr zone=socketio:10m rate=20r/s;
limit_req_zone $binary_remote_addr zone=auth:10m    rate=10r/m;
limit_req_zone $binary_remote_addr zone=api:10m     rate=30r/s;
```

Проверка и перезагрузка:
```bash
nginx -t
nginx -s reload
```

---

## Стандартный аккаунт администратора

Первый администратор создаётся автоматически при первом запуске из
`FIRST_ADMIN_USERNAME` / `FIRST_ADMIN_PASSWORD` (по умолчанию `admin` / `admin123`
— только в development; в production слабый пароль запрещён конфигурацией).

| Логин | Пароль |
|---|---|
| `admin` | значение `FIRST_ADMIN_PASSWORD` из `.env` |

**После первого входа немедленно смените пароль в настройках профиля.**
Смена `FIRST_ADMIN_PASSWORD` в `.env` не меняет пароль уже существующего админа.

---

## Тесты

```bash
npm test              # все тесты
npm run test:coverage # с покрытием
```

Тесты находятся в `tests/` (unit и integration).

---

## Правила игры

1. Зарегистрируйтесь или войдите.
2. Создайте комнату (категория, размер поля, приватность) или присоединитесь к открытой.
3. Игроки ходят по очереди: каждый ход — открыть две карты.
   - **Совпадение** → карты остаются открытыми, ход продолжается, комбо растёт.
   - **Несовпадение** → карты закрываются, ход переходит к сопернику, комбо сбрасывается.
4. Когда все пары найдены, подсчитываются очки. При равенстве — ничья.

---

## Лицензия

MIT
