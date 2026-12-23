# Redis в Metro Memory

## Зачем Redis?

Без Redis приложение полностью работоспособно в dev — данные хранятся в MySQL, сессии — в памяти процесса. Redis — слой оптимизации и общей состояния, который включается автоматически при наличии переменной `REDIS_URL`. В production Redis **обязателен по умолчанию** (`REDIS_REQUIRED` включён, если явно не задан `REDIS_REQUIRED=false`): сессии и rate-limit обязаны жить в Redis, а не в памяти процесса.

| Что улучшает | Без Redis | С Redis |
|---|---|---|
| **Сессии пользователей** | Память процесса (теряются при рестарте) | Redis Hash: ~0.1 мс, TTL-очистка автоматически |
| **API-кэш** | In-memory L1 (только текущий инстанс) | L1 память + L2 Redis (общий между инстансами) |
| **Таблица лидеров** | In-memory Map (теряется при рестарте) | Redis: шарится между инстансами, persist |
| **История чата** | In-memory Map (теряется при рестарте) | Redis: переживает рестарты, TTL 24ч/1ч |
| **Бот-трекер** | In-memory (не работает на N инстансах) | Redis Hash: точный счётчик на всех нодах, TTL 5 мин |
| **Список пользователей** | Запрос к БД на каждый запрос | Redis: кэш 30 сек |
| **ServerInfo / Announcements** | Загружаются из БД при каждом старте | Redis: быстрый холодный старт, синхронно между нодами |
| **Rate limiting (HTTP)** | In-memory (не работает на N инстансах) | Redis: точный счётчик на всех нодах |
| **Rate limiting (WS, клики, кулдауны)** | In-memory Map (не работает на N инстансах) | Redis: INCR + PEXPIRE, общий для всех нод |
| **Флаг «игрок в игре»** | In-memory Set (только текущий инстанс) | Redis Set: друзья видят статус независимо от инстанса |
| **Socket.IO** | In-memory adapter (только 1 инстанс) | Redis adapter: горизонтальное масштабирование |

---

## Отказоустойчивость (Graceful Degradation)

Если Redis **недоступен** (не запущен, упал, сетевая ошибка) — приложение автоматически переходит в режим fallback:

```
Redis недоступен
    ↓
[Сессии]            → память процесса (только dev)
[API-кэш]           → только L1 in-memory (текущий инстанс)
[Leaderboard]       → in-memory Map (кэш 30 сек)
[История чата]      → in-memory Map (до рестарта)
[Бот-трекер]        → in-memory Map
[Список юзеров]     → прямой запрос к БД
[Rate limit HTTP]   → express-rate-limit (in-memory)
[Rate limit WS]     → in-memory Map (utils/rateStore.js)
[Флаг «в игре»]     → in-memory Set (services/friendNotifier.js)
[Socket.IO]         → default in-memory adapter (1 инстанс)
```

Когда Redis **восстанавливается** — клиент автоматически переподключается (экспоненциальный backoff, до 30 сек между попытками). Новые операции снова пойдут через Redis.

**Ни одна ошибка Redis не крашит приложение.** Все операции обёрнуты в try/catch с логированием и fallback-логикой.

**Строгий режим: `REDIS_REQUIRED=true`.** Фолбэк выше — режим разработки. В бою сессии и rate-limit обязаны жить в Redis: с этим флагом сервер без доступного Redis **не стартует** (гейт в `server.js` завершает процесс), а падение Redis после старта переводит `/ready` в 503 — мониторинг увидит деградацию вместо молчаливой работы на памяти процесса. Флаг не завязан на `NODE_ENV`; в production включён по умолчанию.

**Socket.IO adapter: `SOCKETIO_REDIS_REQUIRED`.** Требование к Socket.IO Redis-adapter контролируется отдельно и по умолчанию наследует `REDIS_REQUIRED`: несколько инстансов без adapter невозможны (события не ходят между процессами). `true` делает провал инициализации adapter фатальным на старте, `false` разрешает деградацию до in-memory adapter (видна в `/ready` как `redis_adapter: down`). Состояние подписчика отслеживается и после старта: потеря соединения подписчика при живом основном клиенте гасит `redis_adapter` в `/ready`.

Комбинация `REDIS_REQUIRED=false` + `SOCKETIO_REDIS_REQUIRED=true` допустима (аудит 6, P2), но `/ready` в ней всё равно требует живой Redis: adapter и сессионный store работают на одних клиентах, и потеря основного клиента даёт 503 (`redis: down (required)`), даже если инициализация adapter когда-то прошла. Старт в такой комбинации сопровождается предупреждением в логе.

---

## Пространство имён ключей

```
metro:sess:{sessionId}          — сессии пользователей (connect-redis)   (TTL 86400 сек)
metro:api:{route}:{params}      — двухуровневый API-кэш                  (TTL зависит от маршрута)
metro:lb:v2:{category}          — кэш leaderboard (v2)                   (TTL 30 сек)
metro:chat:{roomId}             — история чата лобби                     (TTL 86400 сек)
metro:chat:{roomId}             — история чата игровой комнаты           (TTL 3600 сек)
metro:bot:{userId}              — состояние бот-трекера (Hash)           (TTL 300 сек, авто)
metro:users:list                — список пользователей лобби             (TTL 30 сек)
metro:server:info               — serverInfo (объявления)                (без TTL, обновляется при изменении)
metro:server:announcements      — текст объявлений                       (без TTL, обновляется при изменении)
metro:ingame                    — Set «игрок сейчас в игре» (sAdd/sRem)  (без TTL; чистится при выходе из игры)
metro:rl:{auth|reg|suggest|api}:{ip} — HTTP rate-limit (rate-limit-redis) (TTL = окно лимитера)
metro:rs:{ns}:{id}              — WS-события, клики, кулдауны (rateStore) (TTL = окно, PEXPIRE в мс)
```

Пространства `ns` для `metro:rs:`: `click` (троттлинг кликов по картам: 10 кликов/1 сек — burst),
`createRoom`, `joinRoom`, `spectateRoom` (кулдауны комнат, max=1), `dm` (кулдаун личных сообщений),
`wsrl` (троттлинг WebSocket-событий, id = `userId:event`).

Все ключи с префиксом `metro:` — можно безопасно запустить `FLUSHDB` без риска сломать другие приложения на том же Redis-сервере (при использовании отдельной БД, см. ниже).

---

## Архитектура кэширования

### Двухуровневый API-кэш (middleware/apiCache.js)

```
Запрос /api/leaderboard
    ↓
[L1] In-memory Map — попадание? → ответ за 0 мс
    ↓ промах
[L2] Redis GET metro:api:... — попадание? → ответ, заполняем L1
    ↓ промах
[DB] MySQL — результат → заполняем L2 → заполняем L1 → ответ
```

При обновлении данных сбрасываются оба уровня (`invalidateApiCache`).

### Бот-трекер (services/botTracker.js)

Использует Redis Hash (`HSET / HGET / HEXPIRE`) для хранения:
- `unfinished` — количество незакончённых партий с ботом
- `blockedUntil` — timestamp блокировки (если превышен лимит)

TTL 5 минут автоматически очищает записи неактивных пользователей.

### Rate limiting — два слоя

**Слой 1 — HTTP-запросы (middleware/rateLimit.js).** Классический `express-rate-limit`
с магазином `rate-limit-redis` (префикс `metro:rl:`):

| Лимитер | Окно | Лимит | Примечание |
|---|---|---|---|
| `authLimiter` | 15 мин | 20 | только неудачные попытки (`skipSuccessfulRequests`) |
| `registerLimiter` | 1 час | 5 | |
| `suggestLimiter` | 1 час | 5 | |
| `apiLimiter` | 1 мин | 120 | `/api/health` и `/api/csrf` пропускаются |

Тексты ошибок локализованы: сообщения выдаёт фабрика `makeRateLimitHandler(msgKey)`
(перевод замыкается в обработчике — кастомные опции в `express-rate-limit` запрещены,
`ERR_ERL_UNKNOWN_OPTION`).

**Слой 2 — WebSocket и игровые действия (utils/rateStore.js).** Универсальный стор
`hit(namespace, id, windowMs, max)`: фиксированное окно, `max=1` — классический кулдаун.
Ключ `metro:rs:{ns}:{id}`, на первом обращении в окне — `INCR` + **`PEXPIRE` (миллисекунды)**.

Почему `PEXPIRE`, а не `EXPIRE`: `EXPIRE` округляет до целых секунд, и окно в 300 мс
превращалось в 1 секунду — второй клик по карте «съедался» и требовалось повторное
нажатие. Сейчас троттлинг кликов — burst **10 кликов / 1 сек**, что покрывает быстрые
двойные клики без потери отзывчивости.

---

## Установка Redis

### Вариант 1 — системный пакет (Ubuntu/Debian)

```bash
sudo apt update
sudo apt install redis-server

# Проверка
redis-cli ping
# → PONG

# Статус
systemctl status redis-server
```

Конфиг: `/etc/redis/redis.conf`

### Вариант 2 — Docker (быстрый старт)

```bash
docker run -d \
  --name metro-redis \
  --restart unless-stopped \
  -p 127.0.0.1:6379:6379 \
  -v redis-data:/data \
  redis:7-alpine \
  redis-server --appendonly yes --maxmemory 256mb --maxmemory-policy allkeys-lru
```

Проверка:
```bash
docker exec metro-redis redis-cli ping
# → PONG
```

### Вариант 3 — Docker Compose (рекомендуется)

Добавьте Redis в `docker-compose.yml` вашего проекта:

```yaml
services:
  app:
    build: .
    environment:
      - PORT=5000
      - REDIS_URL=redis://redis:6379/0
      - SESSION_SECRET=your-very-long-secret-here
    depends_on:
      redis:
        condition: service_healthy
    ports:
      - "5000:5000"
    restart: unless-stopped

  redis:
    image: redis:7-alpine
    command: >
      redis-server
      --appendonly yes
      --maxmemory 256mb
      --maxmemory-policy allkeys-lru
      --save 60 1
    volumes:
      - redis-data:/data
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 10s
      timeout: 3s
      retries: 3
    restart: unless-stopped

volumes:
  redis-data:
```

---

## Подключение к приложению

### Минимальная конфигурация

Установите переменную окружения `REDIS_URL`:

```env
# Локальный Redis без пароля, БД 0
REDIS_URL=redis://127.0.0.1:6379/0

# Redis с паролем
REDIS_URL=redis://:your-password@127.0.0.1:6379/0

# Redis через Unix-сокет (быстрее на одном хосте)
REDIS_URL=redis+unix:///var/run/redis/redis.sock?db=0

# Redis Sentinel
REDIS_URL=redis-sentinel://:password@sentinel1:26379,sentinel2:26379/mymaster/0

# Redis Cluster
REDIS_URL=redis://127.0.0.1:7000?type=cluster
```

### Рекомендуется: отдельная БД

Redis поддерживает до 16 баз данных (0–15). Используйте отдельную, чтобы не смешивать данные:

```env
REDIS_URL=redis://127.0.0.1:6379/1   # БД 1 для Metro Memory
```

### Полный пример `.env`

```env
PORT=5000
SESSION_SECRET=замените-на-64+-случайных-символа
REDIS_URL=redis://127.0.0.1:6379/0
MYSQL_HOST=localhost
MYSQL_USER=db_user
MYSQL_PASSWORD=пароль
MYSQL_DATABASE=memorydb
FIRST_ADMIN_USERNAME=admin
FIRST_ADMIN_PASSWORD=admin123
BCRYPT_ROUNDS=12
MAIL_TLS_REJECT_UNAUTHORIZED=true
```

---

## Конфигурация Redis (`redis.conf`)

Рекомендуемые настройки для продакшн:

```conf
# /etc/redis/redis.conf

# Привязать только к localhost (не открывать наружу без необходимости)
bind 127.0.0.1 ::1

# Порт (стандарт)
port 6379

# Пароль (рекомендуется)
requirepass your-strong-password-here

# Максимальная память (настройте под сервер)
maxmemory 256mb

# Политика вытеснения: удалять наименее используемые ключи
# Подходит, т.к. все наши ключи нечувствительны к потере
maxmemory-policy allkeys-lru

# Персистентность: AOF (надёжнее RDB для наших данных)
appendonly yes
appendfsync everysec

# Ограничение подключений
maxclients 100

# Таймаут idle-подключений (сек, 0 = выкл)
timeout 300

# Отключить опасные команды (необязательно, но рекомендуется)
rename-command FLUSHALL ""
rename-command FLUSHDB  ""
rename-command CONFIG   ""
rename-command DEBUG    ""
```

После изменения конфига:
```bash
sudo systemctl restart redis-server
```

---

## Проверка работы

### 1. Убедитесь, что Redis запущен

```bash
redis-cli ping
# → PONG

redis-cli info server | grep redis_version
# → redis_version:7.x.x
```

### 2. Запустите приложение

```bash
REDIS_URL=redis://127.0.0.1:6379/0 node server.js
```

В логах должно появиться:
```
[Redis] Connected
[Redis] Using Redis session store
[Static] Serving optimised build from dist/
Metro Memory running on port 5000
```

Если Redis недоступен:
```
[Redis] Initial connection failed — fallback mode active: ...
[Session] Using in-memory session store (dev only)
Metro Memory running on port 5000
```

### 3. Проверьте health endpoint

```bash
curl http://localhost:5000/health
# → {"status":"ok","uptime":5,"timestamp":1766000000000,"redis":"disabled"}
```

Поле `redis` принимает три значения:
- `connected` — Redis активен;
- `degraded (fallback active)` — `REDIS_URL` задан, но соединения нет (работа продолжается в памяти);
- `disabled` — `REDIS_URL` не задан.

Есть также `/ready` — готовность БД (503, пока база инициализируется).

### 4. Откройте Swagger UI

```
http://localhost:5000/api/docs
```

### 5. Просмотр ключей в Redis

```bash
# Все ключи Metro Memory
redis-cli KEYS "metro:*"

# Количество активных сессий
redis-cli KEYS "metro:sess:*" | wc -l

# Посмотреть кэш leaderboard (категория "all")
redis-cli GET "metro:lb:v2:all"

# Состояние бот-трекера конкретного пользователя
redis-cli HGETALL "metro:bot:42"

# Кэшированный список пользователей
redis-cli GET "metro:users:list"

# ServerInfo / Announcements
redis-cli GET "metro:server:info"
redis-cli GET "metro:server:announcements"

# Флаги «игрок сейчас в игре»
redis-cli SMEMBERS "metro:ingame"

# Счётчики rateStore (клики, кулдауны комнат, WS-события)
redis-cli --scan --pattern "metro:rs:*"

# Счётчики HTTP rate-limit
redis-cli --scan --pattern "metro:rl:*"

# Мониторинг команд в реальном времени
redis-cli MONITOR
```

---

## Мониторинг

### Встроенная статистика Redis

```bash
# Общая информация
redis-cli INFO

# Только статистика памяти
redis-cli INFO memory

# Количество команд в секунду (ops/sec)
redis-cli INFO stats | grep instantaneous_ops_per_sec

# Keyspace (список БД с количеством ключей)
redis-cli INFO keyspace
```

### Полезные метрики

| Метрика | Команда | Норма |
|---|---|---|
| Память | `INFO memory` → `used_memory_human` | < `maxmemory` |
| Hit rate кэша | `INFO stats` → `keyspace_hits / (hits + misses)` | > 80% |
| Подключений | `INFO clients` → `connected_clients` | < `maxclients` |
| Эвикшен ключей | `INFO stats` → `evicted_keys` | 0 в норме |

---

## Горизонтальное масштабирование

**Поддерживаемая эксплуатационная модель — ровно один инстанс приложения**
(README «Горизонтальное масштабирование», `docs/production-single-instance.md`).
Redis делает общими между процессами сессии, rate-limit, API-кэш, чат,
leaderboard и события Socket.IO (adapter), но **не игровое состояние**: активные
партии (`rooms` в `services/roomManager.js`) — объект в памяти конкретного
процесса. Схема ниже — так выглядела бы НЕработающая конфигурация (каждый
Node.js видит только свои комнаты):

```
           nginx (балансировщик)
          /                    \
   Node.js #1              Node.js #2
      |                        |
      +----------Redis----------+
       (сессии, API-кэш, чат, leaderboard, бот-трекер, Socket.IO events)
```

```nginx
# НЕ ДЛЯ PRODUCTION: состояние комнат в памяти процесса — второй инстанс
# сломает игру, несмотря на ip_hash (два игрока одной комнаты с разных IP
# гарантированно разойдутся по разным инстансам)
upstream metro_memory {
    ip_hash;   # Sticky sessions по IP
    server 127.0.0.1:5000;
    server 127.0.0.1:5001;
    keepalive 32;
}
```

**Что нужно для настоящей мультинстансности** (отдельная итерация разработки):
общее хранилище комнат и ходов (Redis/БД) либо маршрутизация по владельцу
комнаты — централизованный маппинг `roomId → instance` (например, в Redis),
чтобы все участники комнаты попадали на её инстанс. При N инстансах фоновые
задачи (автобэкап, сброс сезона) выполнятся N раз — понадобится distributed-lock
или выделенный воркер. Общие сессии и adapter — необходимая, но НЕ достаточная
база. До этого — один инстанс (`docs/production-single-instance.md`, README
«Горизонтальное масштабирование»).

---

## Troubleshooting

### Redis не подключается

```bash
# Проверить статус
systemctl status redis-server

# Проверить порт
ss -tlnp | grep 6379

# Проверить брандмауэр (если Redis на другом хосте)
telnet redis-host 6379
```

### Ошибка `WRONGTYPE Operation against a key holding the wrong kind of value`

Старые ключи с другим типом. Очистите их:
```bash
redis-cli DEL "metro:chat:lobby"
# или полная очистка пространства имён:
redis-cli --scan --pattern "metro:*" | xargs redis-cli DEL
```

### Память Redis быстро растёт

Убедитесь, что установлен `maxmemory` и `maxmemory-policy allkeys-lru` в конфиге.

### Сессии теряются при рестарте

Если используется Redis с `appendonly no` (только RDB), данные могут теряться. Включите AOF:
```conf
appendonly yes
appendfsync everysec
```

### Сессии не переживают рестарт без Redis

Без `REDIS_URL` сессии живут в памяти процесса и пропадают при рестарте — для боевого сервера задайте `REDIS_URL` (см. выше).

### API-кэш отдаёт устаревшие данные

L1-кэш сбрасывается автоматически при обновлении данных. Если нужно сбросить вручную:
```bash
# Сбросить весь API-кэш в Redis
redis-cli --scan --pattern "metro:api:*" | xargs redis-cli DEL
```
