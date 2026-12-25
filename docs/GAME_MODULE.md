# Игровой модуль: контракт оболочки и игры (v1)

Цель: оболочка приложения (аккаунты, комнаты, чат, монеты, рейтинг, квесты,
журнал финишей, модерация) не зависит от правил конкретной игры. Игра —
подключаемый модуль в `games/<type>/`. Замена «Памяти» на другую игру
(Vampire Survivors 2P и т.д.) не должна требовать правок оболочки.

Принцип: **не переписывать, а вырезать**. Контракт вырос из кода, прошедшего
аудиты партий H–J; все инварианты живут в оболочке в единственном экземпляре.

---

## 1. Граница ответственности

| Оболочка (не меняется при смене игры) | Модуль игры (`games/<type>/`) |
|---|---|
| auth/сессии, CSRF, is_admin | правила и состояние партии (`room`-поля, принадлежащие модулю) |
| комнаты: лобби, MAX_ROOMS, кулдауны, приватность (invitedUsers), roomsList | валидация конфига партии (gridSize/категория/режим) |
| rejoin-окна (10 мин), слот-ассерты, finishing-guard | обработчики действий (`handlers`) |
| rate limits: сокет-кап, handshake, wsRateLimit, action-гварды | боты: сложности и ход/шаг |
| finishJournal (exactly-once finish_key), recordFinish | метрика прогресса `hasProgress` (антис-ферма) |
| coinsService (атомарные списания),Gift/переводы | зритель: `spectatorView` (что можно показывать) |
| ratingService (Elo) — только для `competitive: true` | rejoin-состояние: `rejoinState` |
| outbox (квесты/достижения), лидерборд-инфраструктура | сборка итога: `buildFinishResult` |
| чат, DM, друзья, админка, миграции | |

Модуль **не имеет** прямого доступа к finishJournal/coinsService-транзакциям
финиша/ratingService — только через `shell.finishGame(io, room, roomId)`.

## 2. Интерфейс модуля

```js
// games/<type>/index.js
module.exports = {
    type: 'memory',            // уникальный идентификатор (= game_type в БД)
    competitive: true,         // false → Elo/рейтинг не пишутся (кооп)
    // ── ходовые игры (Phase 1) ──
    actionGuards: [            // generic антифлуд оболочки (rateStore)
        { event: 'cardClick', max: 10, windowMs: 1000 },
    ],
    handlers: {                // WS-события модуля; гварды и участие проверяет оболочка
        useHint(io, socket, userId, room, payload) {},   // userId — ТОЛЬКО из сессии
    },
    // ── real-time игры (Phase 3, VS) ──
    startLoop(io, room) {},    // setInterval-тик сервера (≤ 10 Гц)
    stopLoop(room) {},         // обязательная остановка при закрытии комнаты
    inputGuards: [{ event: 'vsInput', max: 30, windowMs: 1000 }],
    // ── жизненный цикл ──
    parseConfig(data) → { category, gridSize, totalPairs }, // sync-кламп конфига
    validateCategory(category, cb) / getCategoryEmojis(category, cb),
    pickCategoryEmojis(category, totalPairs, imageEmojis) → массив | undefined,
    buildFields(gridSize, totalPairs, deal) → поля состояния комнаты,
    dealDeck(totalPairs) → колода (сдача при join),
    clampDifficulty(d) → сложность бота,          // боты — прерогатива модуля
    onStartPayload(room) → { turn, playerStats, ... },      // доп. поля gameStart
    spectatorState(room) → payload | null,  // ТОЛЬКО публичные данные (без deck)!
    rejoinState(room) → payload | null,     // восстановление доски после ребджойна
    hasProgress(room) → bool,               // бот-ферма: есть ли смысл в досрочном итоге
    bot: { difficulties: [...], step(io, room, roomId) } | null,
    // ── финиш ──
    buildFinishResult(room) → result | null, // см. §3
};
```

Регистрация: `games/index.js` вызывается из хвоста `services/gameLogic.js`
(после `registry.registerShell(...)`). Модули получают сервисы оболочки лениво,
через `registry.getShell()` — циклических require нет.

## 3. Стандартизованный итог партии

```js
buildFinishResult(room) → {
    isBotGame: bool,
    botDifficulty?: 'easy'|'medium'|'hard'|'grandmaster',
    humans: [{                 // только реальные игроки, порядок = room.players
        id, name, score,
        outcome: 'win'|'draw'|'loss',
        reward: <монеты>,
        isWinner: bool,
        quest:   { isWinner, maxCombo, ... },       // для outbox-квестов
        check:   { isBotGame, myScore, oppScore, hintsUsed, ... },
    }],
    display: { opponent: { name, score } } | null, // бот для экрана итогов
    details: { ...игро-специфичные поля истории },  // → колонки/JSON game_history
    rematchData: { p1Id, p2Id, ... } | null,        // реванш для 1v1 competitive
}
```

Оболочка собирает из этого recordFinish-payload (история + rewards + Elo +
лидерборд + outbox одним коммитом), эмитит gameOver, создаёт реванш и чистит
комнату. Формат payload для существующих игр не меняется (детали — top-level
поля, как сегодня); в Phase 2 добавляются `game_type` и JSON-`details`.

### Data-seam (Фаза 2a, миграция 008)

- `game_history.game_type` — какой модуль сыграл матч; пишется оболочкой из
  `mod.type`. `NULL` = исторические партии «Памяти», чтения трактуют как
  `memory`.
- PvP-статистика (win/loss, личные встречи, серии) считает только
  `game_type IS NULL OR 'memory'` — кооперативные режимы других игр не
  смешиваются с соревновательными.
- Лидерборд: неймспейс — через `details.category` модуля (у «Памяти» это
  категория карт; кооп-игра может отдать свой ключ, например `vs`).
  Схема таблицы не меняется.
- Модуль кооп-игры (`competitive: false`) не получает Elo: оболочка пишет
  блок `rating` только для соревновательных.

## 4. Инварианты оболочки (охраняются независимо от игры)

1. Exactly-once финиша: `room.finishing` ставится синхронно на входе
   `finishGame`; finishKey генерирует оболочка, дедуп — UNIQUE в БД (миграция 006).
2. `closeRoom` не вешает abandon-loss при идущем финише (`!room.finishing`).
3. Abandon-инверсия: луз получает реально отключившийся участник.
4. Бот-ферма: досрочный выход из `isBotMatch` не финишит партию и не платит;
   `hasProgress` модуля определяет «есть ли прогресс»; createBotRoom под
   MAX_ROOMS и кулдауном; слоты botTracker.
5. Rejoin: слот принадлежит переподключающемуся (`players[idx].id === userId`),
   `room.finishing` закрывает ребджойн, записи чистятся при финише.
6. Приватность: приватные комнаты не перечислимы (roomsList), join — по
   серверному инвайту; spectate приватных запрещён.
7. Секреты партии не утекают: `spectatorView`/`publicRoomCard` отдают только
   публичные данные (для памяти: deck никогда не попадает зрителю).
8. userId всегда из сессии, никогда из payload.
9. Все действия — под actionGuards/inputGuards (rateStore, per-user).
10. Журнал деградировал → создание матчей запрещено (`matchCreationBlockedReason`).

## 5. Требования реального времени (будущие real-time игры; пилот VS отменён)

- Сервер-авторитарный тик ≤ 10 Гц (setInterval на комнату); клиент —
  интерполяция 100–150 мс, ввод — события ≤ 30/с (декларативные inputGuards).
- Снапшот на тик в комнату: компактные массивы (числа), ≤ ~1.5 КБ;
  полный снапшот — при join/rejoin/spectate.
- Кооп: общая арена; `competitive: false` → Elo не пишется, исход клиенту —
  общий; остановка цикла обязательна на всех путях закрытия комнаты
  (`mod.stopLoop` из deleteRoom/closeRoom).
- Реализовано НЕ было: требования сохранены как ТЗ на будущий real-time
  модуль; соответствующие швы оболочки в код сейчас не включены.

## 6. Фазы и статус

| Фаза | Содержание | Статус |
|---|---|---|
| 0 | Этот документ | ✅ |
| 1a | Правила памяти → `games/memory/`, gameLogic = оболочка, поведение неизменно | ✅ |
| 1b | Хендлеры (useHint), конфиг комнат (parseConfig/buildFields/категории), осколки spectator/rejoin и `room.gameType` — через реестр | ✅ |
| 2a | Миграция 008: `game_type` в game_history/лидерборде, фильтры PvP-статистики | ✅ |
| 2b | Выбор режима в лобби (селект `#roomGameType`, бейдж типа на тайле комнаты) | ✅ |
| 2c | Сплит клиента: `game.js` = shell, `games/memory.js` = клиент модуля, `coins.js` | ✅ |
| 3 | Пилот `games/vs/` (кооп-арена) | ❌ отменён по решению владельца: VS удалён полностью, включая специфичные швы (outcomes/competitive/stopLoop/inputGuards/абандон-гвард); swap-ready архитектура Фаз 0–2c сохранена |
| 4 | Второй модуль: `games/mines/` «Сапёр-дуэль» (competitive, ходовая) + пер-игровые рейтинги (миграция 009) + косметика `mine_skin` | ✅ |

Гейт после каждой фазы: jest RC=0, `/ready` зелёный, jsdom-харнесс прод-бандла.

## 7. Клиентский контракт (shell ↔ клиент игры)

Клиент зеркалит серверный сплит. Все файлы — классические скрипты в общем
глобальном скоупе, порядок загрузки задаёт `JS_ENTRIES` в `scripts/build.js`
и блок `<script defer>` в `index.html`:

```
js/game.js              — shell: экраны, статус-бар, чат, реванш, оверлеи, safeOn
js/coins.js             — монеты (Memcoin): coinsUpdate, «дождь» — часть оболочки
js/games/<type>.js      — клиент модуля игры; регистрирует window.GameClient
js/games/memory-local.js— оффлайн-режим памяти (использует window-экспорты модуля)
```

`window.GameClient` (необязателен: shell работает и без него):

| Хук | Когда вызывает shell | Контракт |
|---|---|---|
| `start(data)` | `startGameLogic` | игровая часть старта: категория/колода, доска, префлоа |
| `spectate(data)` | `spectateStart` | восстановление доски из `spectatorState` |
| `rejoin(data)` | `gameReconnect` | восстановление доски из `rejoinState` |
| `initTurnState(room)` | `updateGameStatus` | сброс состояния хода (комбо/точность) |
| `resetTurnUi()` | `gameOver` | сброс игрового UI поверх модалки итогов |
| `gameOverExtras(data, p1, p2)` | `gameOver` | `string` — игровые метрики в `#gameOverScores` |

Инварианты: shell не знает правил игры (никаких `cardClick`/комбо в game.js);
события модуля (`cardOpened/matchFound/...`) модуль подписывает сам через
`safeOn`; серверные состояния приходят только в формах `rejoinState`/
`spectatorState` — deck клиенту не передаётся (cleanRoomData).

Примечание к 1b: существующие per-user лимиты (cardClick 10/сек, useHint 5/сек)
остаются в shell-хендлерах как generic-инфраструктура; декларативные
actionGuards/inputGuards применяются оболочкой (`handleModuleInputs`).

## 8. Второй модуль: «Сапёр-дуэль» (games/mines, Фаза 4)

Первый не-памятный модуль: ходовая дуэль на общем поле с минами. Правила:
вскрыл число — ход переходит сопернику (нули вскрываются флудом); вскрыл
мину — забрал её себе (score +1) и ходит снова. Партия до последней мины,
у кого больше — победил. Дедукция общая, побеждает более быстрый вычислитель.

- Сетки/мины: 8×8/10, 10×10/16, 12×12/24 (`engine.MINES_PER_GRID` —
  единственный источник; `parseConfig` и `dealDeck` берут оттуда).
- Секрет партии — раскладка мин в `room.deck` (формат как у памяти:
  `-1` = мина, иначе число соседей). `cleanRoomData` его не публикует;
  `spectatorState`/`rejoinState` отдают только открытые клетки
  (`msOpen`) и владельцы мин (`msOwners`) — инвариант 7.
- Ввод: `msClick` через декларативные `inputGuards` (10/сек на игрока),
  хендлер `processCell` — сервер-авторитарный.
- Подсказки: `ms_safe` (безопасная клетка, предпочтение дедукции),
  `ms_mine` (только гарантированная дедукцией мина; иначе `hintError
  no_target` без списания), `extra_turn` — общий с памятью (ход остаётся
  после вскрытия). Лимит `hint_limit` общий; стоимости
  `hint_cost_ms_safe`/`hint_cost_ms_mine` — в server_settings (админка).
- Финиш: `buildFinishResult` — награды как у памяти × множитель поля
  (8→1.0, 10→1.5, 12→2.0); `details = { category: 'mines', gridSize,
  mineCount }`; реванш через `rematchData` (оболочка пересобирает конфиг
  через `parseConfig`).
- Кубик (`dice`) в gameStart отключён: `onStartPayload → { dice: false }`.

## 9. Пер-игровые рейтинги (миграция 009)

Рейтинг памяти остаётся в `users.rating*` (поверхности не менялись).
Другие competitive-игры пишут в `user_game_ratings`
(PK user_id+game_type: rating/rating_games/серии/peak) — строки создаются
`INSERT IGNORE` при первом рейтинговом матче, чтение-запись под
`SELECT ... FOR UPDATE` в той же транзакции, что и запись матча.

- `ratingService.applyMatchInTx(tx, p1, s1, p2, s2, gameType)` — диспетчер:
  `isCoreRating` (NULL/'memory') → старый путь в users, иначе per-game
  (`applyPerGameMatchInTx`). Математика Elo — общая чистая `_eloCalc()`;
  `applyAbandonLoss(leaver, opp, gameType, cb)` принимает gameType
  (старые вызовы `(leaver, opp, cb)` = память).
- `game_history.game_type` пишется оболочкой; PvP-статистика/личные встречи
  (`getUserPvpStats`/`getHeadToHead`) фильтруются по игре.
- ОБЩИЙ рейтинг (бейдж лиги в хедере, глобальный топ, `/api/leaderboard/me`,
  `/search`) — средневзвешенное по числу матчей: `users.rating×users.rating_games`
  плюс per-game строки с `rating_games > 0`; фолбэк 1500. SQL-фрагменты —
  `overallExpr(u, gr)` / `overallJoin(u, gr)` / `overallPeakExpr(u, gr)`.
- Профиль: `getPerGameRatings` — память всегда + сыгранные игры;
  оверлей перед матчем — `getPlayerRatingInGame(userId, gameType)`
  (рейтинг именно той игры, которая начинается).
- `users.win_streak` — ГЛОБАЛЬНАЯ серия матчей (не per-game).

## 10. Косметика сапёра (`mine_skin`)

Символ захваченной мины: категория магазина `mine_skin`
(`users.active_mine_skin`, sanitize `symbol ≤ 8`). `getPlayerGameCosmetics`
отдаёт `mineSymbol` → `applyGameCosmetics` → `cleanRoomData` → клиент
(`player.mineSymbol`, CSS `--mine-symbol`). Дефолт `mine_default 💣` бесплатный.
