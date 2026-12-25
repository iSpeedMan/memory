'use strict';

// Пер-игровые рейтинги: память пишет в users (поверхность не меняется),
// остальные игры — в user_game_ratings; общий рейтинг — средневзвешенное
// по числу матчей. Регрессия к «обоим игрокам поражение» уже покрыта в
// ratingService.test.js — здесь только per-game ветки.

const db = require('../../db');
const ratingService = require('../../services/ratingService');
const gameHistory = require('../../services/gameHistory');

function run(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, err => err ? reject(err) : resolve());
    });
}

function get(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.get(sql, params, (err, row) => err ? reject(err) : resolve(row));
    });
}

function createUser(username, isAdmin = 0) {
    return new Promise((resolve, reject) => {
        db.run(
            'INSERT INTO users (username, password, coins, is_admin) VALUES (?, ?, 1000, ?)',
            [username, 'test', isAdmin],
            function (err) { err ? reject(err) : resolve(this.lastID); }
        );
    });
}

function applyMatch(p1, s1, p2, s2, gameType) {
    return new Promise((resolve, reject) => {
        const cb = (err, res) => err ? reject(err) : resolve(res);
        // gameType — шестой аргумент (совместимость: пятый — callback)
        ratingService.applyMatch(p1, s1, p2, s2, cb, gameType);
    });
}

function abandonLoss(leaver, opp, gameType) {
    return new Promise((resolve, reject) => {
        ratingService.applyAbandonLoss(leaver, opp, gameType, (err, res) => err ? reject(err) : resolve(res));
    });
}

function ratingFor(userId, gameType) {
    return new Promise((resolve, reject) => {
        ratingService.getPlayerRatingInGame(userId, gameType, (err, res) => err ? reject(err) : resolve(res));
    });
}

function overallFor(userId) {
    return new Promise((resolve, reject) => {
        ratingService.getOverallRating(userId, (err, res) => err ? reject(err) : resolve(res));
    });
}

describe('per-game rating: applyMatch пишет в user_game_ratings', () => {
    beforeAll(async () => {
        await db.waitForReady();
    });

    test('матч сапёра: дельты в user_game_ratings, users.rating не тронут', async () => {
        const a = await createUser('pg_match_a');
        const b = await createUser('pg_match_b');

        const res = await applyMatch(a, 7, b, 3, 'mines');
        // Размещение K=40: ровно ±20
        expect(res.players[String(a)].delta).toBe(20);
        expect(res.players[String(b)].delta).toBe(-20);

        const rowA = await get('SELECT rating, rating_games FROM user_game_ratings WHERE user_id = ? AND game_type = ?', [a, 'mines']);
        expect(rowA.rating).toBe(1520);
        expect(rowA.rating_games).toBe(1);

        const rowU = await get('SELECT rating, rating_games FROM users WHERE id = ?', [a]);
        expect(rowU.rating).toBe(1500); // память не затронута
        expect(rowU.rating_games).toBe(0);

        const histA = await get('SELECT game_type, result, delta FROM rating_history WHERE user_id = ? ORDER BY id DESC LIMIT 1', [a]);
        expect(histA.game_type).toBe('mines');
        expect(histA.result).toBe('win');
        expect(histA.delta).toBe(20);
    });

    test('матч памяти (без gameType) по-прежнему пишет в users', async () => {
        const a = await createUser('pg_mem_a');
        const b = await createUser('pg_mem_b');
        await applyMatch(a, 5, b, 0); // gameType undefined = память
        const rowU = await get('SELECT rating FROM users WHERE id = ?', [a]);
        expect(rowU.rating).toBe(1520);
        const rowG = await get('SELECT COUNT(*) AS c FROM user_game_ratings WHERE user_id = ?', [a]);
        // Строка сапёра могла создаться в другом тесте — проверяем отсутствие mines-строки
        const minesRow = await get("SELECT COUNT(*) AS c FROM user_game_ratings WHERE user_id = ? AND game_type = 'mines'", [a]);
        expect(Number(minesRow.c)).toBe(0);
        expect(rowU.rating).toBe(1520);
        expect(rowG).toBeDefined();
    });

    test('админ вне per-game рейтинга: skipped', async () => {
        const admin = await createUser('pg_admin', 1);
        const user = await createUser('pg_admin_u');
        const res = await applyMatch(user, 5, admin, 0, 'mines');
        expect(res.skipped).toBe(true);
        const row = await get('SELECT COUNT(*) AS c FROM user_game_ratings WHERE user_id = ? AND game_type = ?', [admin, 'mines']);
        expect(Number(row.c)).toBe(0);
    });
});

describe('per-game rating: getPlayerRatingInGame / getOverallRating', () => {
    test('неигравший в игре — null; после матча — рейтинг игры', async () => {
        const a = await createUser('pg_read_a');
        expect(await ratingFor(a, 'mines')).toBeNull(); // ещё не играл в сапёр

        await applyMatch(a, 4, await createUser('pg_read_b'), 0, 'mines');
        const r = await ratingFor(a, 'mines');
        expect(r.rating).toBe(1520);
        expect(r.leagueKey).toBeDefined();

        // Память читается из users даже без матчей там
        const mem = await ratingFor(a, 'memory');
        expect(mem.rating).toBe(1500);
    });

    test('общий рейтинг = средневзвешенное по числу матчей', async () => {
        const a = await createUser('pg_overall_a');
        const b = await createUser('pg_overall_b');
        // Память: 1 матч → 1520 (вес 1)
        await applyMatch(a, 5, b, 0);
        // Сапёр: 3 матча до 1580 (K размещения только в первом: 1520 → ещё +12/-12... проще проверить формулу по факту)
        await applyMatch(a, 9, b, 0, 'mines');
        await applyMatch(a, 9, b, 0, 'mines');
        await applyMatch(a, 9, b, 0, 'mines');

        const ov = await overallFor(a);
        const mem = await get('SELECT rating, rating_games FROM users WHERE id = ?', [a]);
        const minesRows = await get('SELECT rating, rating_games FROM user_game_ratings WHERE user_id = ? AND game_type = ?', [a, 'mines']);
        const expected = Math.round(
            (Number(mem.rating) * Number(mem.rating_games) + Number(minesRows.rating) * Number(minesRows.rating_games))
            / (Number(mem.rating_games) + Number(minesRows.rating_games))
        );
        expect(ov.rating).toBe(expected);
        expect(ov.games).toBe(Number(mem.rating_games) + Number(minesRows.rating_games));
        expect(ov.leagueEmoji).toBeDefined();
    });

    test('ни одной игры — общий рейтинг 1500', async () => {
        const u = await createUser('pg_overall_c');
        const ov = await overallFor(u);
        expect(ov.rating).toBe(1500);
        expect(ov.games).toBe(0);
    });

    test('getPerGameRatings: память всегда, сапёр после матчей', async () => {
        const u = await createUser('pg_perlist');
        const list = await new Promise((resolve, reject) => {
            ratingService.getPerGameRatings(u, (err, res) => err ? reject(err) : resolve(res));
        });
        expect(list.map(x => x.gameType)).toEqual(['memory']); // только флагман

        await applyMatch(u, 5, await createUser('pg_perlist_b'), 0, 'mines');
        const list2 = await new Promise((resolve, reject) => {
            ratingService.getPerGameRatings(u, (err, res) => err ? reject(err) : resolve(res));
        });
        expect(list2.map(x => x.gameType)).toEqual(['memory', 'mines']);
        expect(list2[1].rating).toBe(1520);
    });
});

describe('per-game rating: абандон', () => {
    test('абандон сапёра: луз в user_game_ratings, users не тронут', async () => {
        const leaver = await createUser('pg_abd_l');
        const opp = await createUser('pg_abd_o');
        // Подготовка: оппонент уже имеет per-game строку (иначе O = null),
        // лузер после поражения остаётся в той же лиге ( leagueChanged = null )
        await applyMatch(opp, 5, leaver, 0, 'mines');
        const before = await get('SELECT rating FROM user_game_ratings WHERE user_id = ? AND game_type = ?', [leaver, 'mines']);

        const res = await abandonLoss(leaver, opp, 'mines');
        expect(res.delta).toBeLessThan(0);
        expect(res.leagueChanged).toBeNull(); // лига не сменилась

        const row = await get('SELECT rating, rating_games, rating_loss_streak FROM user_game_ratings WHERE user_id = ? AND game_type = ?', [leaver, 'mines']);
        expect(row.rating).toBe(Number(before.rating) + res.delta);
        expect(row.rating_games).toBe(2); // матч + абандон
        expect(row.rating_loss_streak).toBe(2);

        const rowU = await get('SELECT rating, rating_games FROM users WHERE id = ?', [leaver]);
        expect(rowU.rating).toBe(1500);
        expect(rowU.rating_games).toBe(0);

        const hist = await get("SELECT game_type, result FROM rating_history WHERE user_id = ? AND result = 'abandon' ORDER BY id DESC LIMIT 1", [leaver]);
        expect(hist.game_type).toBe('mines');
    });

    test('абандон с админом: skipped, строки не создаются', async () => {
        const admin = await createUser('pg_abd_admin', 1);
        const user = await createUser('pg_abd_u2');
        const res = await abandonLoss(user, admin, 'mines');
        expect(res.skipped).toBe(true);
        const row = await get('SELECT COUNT(*) AS c FROM user_game_ratings WHERE user_id = ? AND game_type = ?', [admin, 'mines']);
        expect(Number(row.c)).toBe(0);
        const row2 = await get('SELECT COUNT(*) AS c FROM user_game_ratings WHERE user_id = ? AND game_type = ?', [user, 'mines']);
        expect(Number(row2.c)).toBe(0);
    });

    test('абандон несуществующего игрока: skipped', async () => {
        const res = await abandonLoss(99999999, 99999998, 'mines');
        expect(res.skipped).toBe(true);
    });

    test('абандон памяти (совместимый вызов без gameType) — в users', async () => {
        const leaver = await createUser('pg_abd_mem');
        const opp = await createUser('pg_abd_mem2');
        await new Promise((resolve, reject) => {
            ratingService.applyAbandonLoss(leaver, opp, (err, res) => err ? reject(err) : resolve(res));
        });
        const rowU = await get('SELECT rating_games FROM users WHERE id = ?', [leaver]);
        expect(rowU.rating_games).toBe(1);
        const rowG = await get("SELECT COUNT(*) AS c FROM user_game_ratings WHERE user_id = ? AND game_type = 'mines'", [leaver]);
        expect(Number(rowG.c)).toBe(0);
    });
});

describe('пер-игровые читатели: админы и SQL-фрагменты', () => {
    test('админ вне рейтинга: overall null, perGame [], inGame null', async () => {
        const admin = await createUser('pg_rd_admin', 1);
        expect(await overallFor(admin)).toBeNull();
        const list = await new Promise((resolve, reject) => {
            ratingService.getPerGameRatings(admin, (err, res) => err ? reject(err) : resolve(res));
        });
        expect(list).toEqual([]);
        expect(await ratingFor(admin, 'mines')).toBeNull();
    });

    test('overallExpr/overallJoin/overallPeakExpr: параметризация алиасами', () => {
        const def = ratingService.overallExpr();
        expect(def).toContain('u.rating_games');
        expect(def).toContain('gr.wcnt');
        const aliased = ratingService.overallExpr('u2', 'gr2');
        expect(aliased).toContain('u2.rating_games');
        expect(aliased).not.toContain('u.rating_games');
        expect(ratingService.overallJoin('u2', 'gr2')).toContain('gr2.user_id = u2.id');
        expect(ratingService.overallJoin()).toContain('gr.user_id = u.id');
        expect(ratingService.overallPeakExpr('u2', 'gr2')).toContain('u2.peak_rating');
        expect(ratingService.overallPeakExpr()).toContain('u.peak_rating');
    });
});

describe('gameHistory: PvP-статистика в разрезе игры', () => {
    function pvpStatsFor(userId, gameType) {
        return new Promise((resolve, reject) => {
            gameHistory.getUserPvpStats(userId, gameType, (err, s) => err ? reject(err) : resolve(s));
        });
    }
    function h2h(a, b, gameType) {
        return new Promise((resolve, reject) => {
            gameHistory.getHeadToHead(a, b, gameType, (err, h) => err ? reject(err) : resolve(h));
        });
    }

    test('getUserPvpStats(userId, gameType) считает только матчи этой игры', async () => {
        const a = await createUser('pg_stats_a');
        const b = await createUser('pg_stats_b');
        // Строки истории пишет оболочка финиша (addGameResult); здесь — прямые
        // вставки: 2 матча сапёра + 1 памяти
        await run(`INSERT INTO game_history
                (player1_id, player2_id, player1_name, player2_name, player1_score, player2_score, winner_id, category, is_bot_game, game_type)
             VALUES (?, ?, 'A', 'B', 5, 0, ?, 'mines', 0, 'mines')`, [a, b, a]);
        await run(`INSERT INTO game_history
                (player1_id, player2_id, player1_name, player2_name, player1_score, player2_score, winner_id, category, is_bot_game, game_type)
             VALUES (?, ?, 'A', 'B', 4, 2, ?, 'mines', 0, 'mines')`, [a, b, a]);
        await run(`INSERT INTO game_history
                (player1_id, player2_id, player1_name, player2_name, player1_score, player2_score, winner_id, category, is_bot_game, game_type)
             VALUES (?, ?, 'A', 'B', 3, 3, NULL, 'animals', 0, 'memory')`, [a, b]);
        const minesStats = await pvpStatsFor(a, 'mines');
        expect(Number(minesStats.total)).toBe(2);
        expect(Number(minesStats.wins)).toBe(2);
        const memStats = await pvpStatsFor(a); // без gameType = память
        expect(Number(memStats.total)).toBe(1);
        expect(Number(memStats.wins)).toBe(0); // ничья
        const h = await h2h(a, b, 'mines');
        expect(h.total).toBe(2);
        expect(h.wins).toBe(2);
    });
});

// ─────────────────── Устойчивость к сбоям ───────────────────
// Анти-фарм проверка НЕ должна срывать матч (та же семантика, что в core-пути),
// сбой транзакции доходит до колбэка, несуществующий участник — null.

function makeFailingGetTx() {
    return () => {
        const wrap = (method) => (sql, params) => new Promise((resolve, reject) => {
            db[method](sql, params, (err, r) => err ? reject(err) : resolve(r));
        });
        let getBroken = false;
        return {
            run: wrap('run'),
            all: wrap('all'),
            // Первый get — анти-фарм проверка: падает один раз, дальше честно
            get: (sql, params) => {
                if (!getBroken) { getBroken = true; return Promise.reject(new Error('farm check boom')); }
                return wrap('get')(sql, params);
            },
        };
    };
}

describe('per-game rating: устойчивость к сбоям', () => {
    test('сбой анти-фарм проверки не срывает матч (память)', async () => {
        const a = await createUser('pg_farm_a');
        const b = await createUser('pg_farm_b');
        const spy = jest.spyOn(db, 'transaction').mockImplementationOnce((fn) => fn(makeFailingGetTx()()));
        try {
            const res = await applyMatch(a, 5, b, 0);
            expect(res.farmApplied).toBe(false);
            expect(res.players[String(a)].delta).toBe(20);
        } finally {
            spy.mockRestore();
        }
    });

    test('сбой анти-фарм проверки не срывает матч (per-game)', async () => {
        const a = await createUser('pg_farm_c');
        const b = await createUser('pg_farm_d');
        const spy = jest.spyOn(db, 'transaction').mockImplementationOnce((fn) => fn(makeFailingGetTx()()));
        try {
            const res = await applyMatch(a, 5, b, 0, 'mines');
            expect(res.farmApplied).toBe(false);
            expect(res.players[String(a)].delta).toBe(20);
        } finally {
            spy.mockRestore();
        }
    });

    test('пер-игровой матч с несуществующим участником — null', async () => {
        const a = await createUser('pg_missing_pg');
        expect(await applyMatch(a, 5, 2147000000, 0, 'mines')).toBeNull();
        // Строка рейтинга существующему не создаётся
        const row = await get('SELECT COUNT(*) AS c FROM user_game_ratings WHERE user_id = ?', [a]);
        expect(Number(row.c)).toBe(0);
    });

    test('сбой транзакции абандона доходит до колбэка (память и per-game)', async () => {
        const spy = jest.spyOn(db, 'transaction').mockImplementation(() => Promise.reject(new Error('tx boom')));
        try {
            const core = await new Promise(resolve => {
                ratingService.applyAbandonLoss(1, 2, (err, r) => resolve({ err, r }));
            });
            expect(core.err).toBeTruthy();
            expect(core.r).toBeNull();
            const perGame = await new Promise(resolve => {
                ratingService.applyAbandonLoss(1, 2, 'mines', (err, r) => resolve({ err, r }));
            });
            expect(perGame.err).toBeTruthy();
            expect(perGame.r).toBeNull();
        } finally {
            spy.mockRestore();
        }
    });
});

// ─────────────────── Защитные ветки (null-строки, пустые id) ───────────────────
// tx.all по контракту возвращает массив; обёртка всё же защищается от null —
// проверяем, что защита даёт «матч не состоялся», а не падение.

function makeNullRowsTx(nullOnCall) {
    return () => {
        const wrap = (method) => (sql, params) => new Promise((resolve, reject) => {
            db[method](sql, params, (err, r) => err ? reject(err) : resolve(r));
        });
        let allN = 0;
        return {
            run: wrap('run'),
            // Вызов nullOnCall (1 = чтение участников, 2 = чтение строк рейтинга
            // после INSERT IGNORE) возвращает null вместо массива
            all: (sql, params) => {
                allN++;
                if (allN === nullOnCall) return Promise.resolve(null);
                return wrap('all')(sql, params);
            },
            get: wrap('get'),
        };
    };
}

function txSpy(txFactory) {
    return jest.spyOn(db, 'transaction').mockImplementation((fn) => fn(txFactory()));
}

describe('per-game rating: защитные ветки', () => {
    afterEach(() => jest.restoreAllMocks());

    test('null-строки участников: матч null (память)', async () => {
        const spy = txSpy(makeNullRowsTx(1));
        try {
            expect(await applyMatch(1, 5, 2, 0)).toBeNull();
        } finally { spy.mockRestore(); }
    });

    test('null-строки участников: матч null (per-game)', async () => {
        const spy = txSpy(makeNullRowsTx(1));
        try {
            expect(await applyMatch(1, 5, 2, 0, 'mines')).toBeNull();
        } finally { spy.mockRestore(); }
    });

    test('null-строки рейтинга после INSERT: матч null (per-game)', async () => {
        // Оба участника должны существовать: иначе отсев раньше чтения строк
        const ua = await createUser('pg_null_a');
        const ub = await createUser('pg_null_b');
        const spy = txSpy(makeNullRowsTx(2));
        try {
            expect(await applyMatch(ua, 5, ub, 0, 'mines')).toBeNull();
        } finally { spy.mockRestore(); }
    });

    test('null-строки: абандон-memory skipped, без записи в users', async () => {
        const spy = txSpy(makeNullRowsTx(1));
        try {
            const res = await abandonLoss(1, 2, null);
            expect(res.skipped).toBe(true);
        } finally { spy.mockRestore(); }
    });

    test('null-строки: абандон per-game skipped на чтении admRows и строк рейтинга', async () => {
        const ua = await createUser('pg_null_c');
        const ub = await createUser('pg_null_d');
        const spy1 = txSpy(makeNullRowsTx(1));
        try {
            const r1 = await abandonLoss(ua, ub, 'mines');
            expect(r1.skipped).toBe(true);
        } finally { spy1.mockRestore(); }
        const spy2 = txSpy(makeNullRowsTx(2));
        try {
            const r2 = await abandonLoss(ua, ub, 'mines');
            expect(r2.skipped).toBe(true);
        } finally { spy2.mockRestore(); }
    });

    test('бот/пустые id в per-game матче — null без обращения к БД', async () => {
        expect(await applyMatch('bot_cpu', 5, 7, 0, 'mines')).toBeNull();
        expect(await applyMatch(null, 5, 7, 0, 'mines')).toBeNull();
    });

    test('getLeague: мусор и границы — фолбэки лестницы', () => {
        expect(ratingService.getLeague('abc').key).toBe('league_dispatcher'); // NaN → база 1500
        expect(ratingService.getLeague(0).key).toBe('league_dispatcher');    // 0 → 1500
        expect(ratingService.getLeague(1099).key).toBe('league_passenger');
        expect(ratingService.getLeague(1800).key).toBe('league_legend');
    });

    test('читатели рейтинга: пустой userId — null/[] без обращения к БД', async () => {
        const gf = (fn, ...args) => new Promise(resolve => fn(...args, (err, res) => resolve({ err, res })));
        expect((await gf(ratingService.getRatingForUser, null)).res).toBeNull();
        expect((await gf(ratingService.getPlayerRatingInGame, null, 'mines')).res).toBeNull();
        expect((await gf(ratingService.getOverallRating, null)).res).toBeNull();
        expect((await gf(ratingService.getPerGameRatings, null)).res).toEqual([]);
    });

    test('абандон per-game без соперника: луз по базовой вероятности', async () => {
        const leaver = await createUser('pg_abd_solo');
        const res = await abandonLoss(leaver, null, 'mines');
        expect(res.delta).toBeLessThan(0);
        const row = await get('SELECT rating_games FROM user_game_ratings WHERE user_id = ? AND game_type = ?', [leaver, 'mines']);
        expect(row.rating_games).toBe(1);
    });
});
