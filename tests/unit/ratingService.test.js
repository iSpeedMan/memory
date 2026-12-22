'use strict';

// Регрессионные тесты рейтинговой системы (Elo).
// Ключевой кейс — баг, при котором счёт соперника читался из строки БД
// (поля score у users нет, т.е. undefined), и ОБА игрока получали поражение.

const db = require('../../db');
const ratingService = require('../../services/ratingService');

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

function applyMatch(p1, s1, p2, s2) {
    return new Promise((resolve, reject) => {
        ratingService.applyMatch(p1, s1, p2, s2, (err, res) => err ? reject(err) : resolve(res));
    });
}

describe('ratingService.applyMatch', () => {
    beforeAll(async () => {
        await db.waitForReady();
    });

    test('победитель получает +, проигравший − (размещение K=40: ровно ±20)', async () => {
        const a = await createUser('elo_win_a');
        const b = await createUser('elo_lose_b');
        const res = await applyMatch(a, 5, b, 0);
        expect(res.players[String(a)].delta).toBe(20);
        expect(res.players[String(b)].delta).toBe(-20);
        expect(res.players[String(a)].new).toBe(1520);
        expect(res.players[String(b)].new).toBe(1480);

        const rowA = await get('SELECT rating, rating_games, rating_win_streak, rating_loss_streak, peak_rating FROM users WHERE id = ?', [a]);
        expect(rowA.rating).toBe(1520);
        expect(rowA.rating_games).toBe(1);
        expect(rowA.rating_win_streak).toBe(1);
        expect(rowA.peak_rating).toBe(1520);

        const rowB = await get('SELECT rating, rating_loss_streak, peak_rating FROM users WHERE id = ?', [b]);
        expect(rowB.rating).toBe(1480);
        expect(rowB.rating_loss_streak).toBe(1);
        expect(rowB.peak_rating).toBe(1500); // пик не растёт от поражения

        const histA = await get('SELECT result, delta FROM rating_history WHERE user_id = ? ORDER BY id DESC LIMIT 1', [a]);
        expect(histA.result).toBe('win');
        expect(histA.delta).toBe(20);
        const histB = await get('SELECT result, delta FROM rating_history WHERE user_id = ? ORDER BY id DESC LIMIT 1', [b]);
        expect(histB.result).toBe('loss');
        expect(histB.delta).toBe(-20);
    });

    test('ничья не меняет рейтинг и не даёт серий', async () => {
        const a = await createUser('elo_draw_a');
        const b = await createUser('elo_draw_b');
        const res = await applyMatch(a, 3, b, 3);
        expect(res.players[String(a)].delta).toBe(0);
        expect(res.players[String(b)].delta).toBe(0);
        const rowA = await get('SELECT rating, rating_games, rating_win_streak, rating_loss_streak FROM users WHERE id = ?', [a]);
        expect(rowA.rating).toBe(1500);
        expect(rowA.rating_games).toBe(1);
        expect(rowA.rating_win_streak).toBe(0);
        expect(rowA.rating_loss_streak).toBe(0);
    });

    test('повторный матч той же пары в пределах 3 часов — фарм-множитель ×0.25', async () => {
        const a = await createUser('elo_farm_a');
        const b = await createUser('elo_farm_b');
        const first = await applyMatch(a, 4, b, 0);
        expect(first.farmApplied).toBe(false);
        expect(first.players[String(a)].delta).toBe(20);
        // Второй матч сразу же: серия победы ×1.1, фарм ×0.25
        const res = await applyMatch(a, 6, b, 0);
        expect(res.farmApplied).toBe(true);
        expect(res.players[String(a)].delta).toBe(5);  // round(40 × 1.1 × 0.25 × 0.443)
        expect(res.players[String(b)].delta).toBe(-5);
    });

    test('матч с админом не меняет рейтинг никому', async () => {
        const admin = await createUser('elo_admin', 1);
        const user = await createUser('elo_plain');
        const res = await applyMatch(admin, 9, user, 0);
        expect(res.skipped).toBe(true);
        const row = await get('SELECT rating, rating_games FROM users WHERE id = ?', [user]);
        expect(row.rating).toBe(1500);
        expect(row.rating_games).toBe(0);
    });

    test('пол 100 не даёт рейтингу уйти ниже минимума', async () => {
        const a = await createUser('elo_floor_a');
        const b = await createUser('elo_floor_b');
        await run('UPDATE users SET rating = 100, rating_games = 20 WHERE id = ?', [a]);
        const res = await applyMatch(a, 0, b, 7);
        expect(res.players[String(a)].new).toBe(100);
        expect(res.players[String(a)].delta).toBe(0); // зажат полом
        expect(res.players[String(b)].delta).toBeGreaterThan(0);
    });

    test('пересечение границы лиг попадает в результат матча', async () => {
        const a = await createUser('elo_league_a');
        const b = await createUser('elo_league_b');
        // Проигравший с 1500 (Диспетчер) падает в 1480 (Машинист) — лига меняется
        const res = await applyMatch(a, 0, b, 5);
        const loser = res.players[String(a)];
        const winner = res.players[String(b)];
        expect(loser.leagueChanged).toEqual({
            direction: 'down',
            from: { key: 'league_dispatcher', emoji: '🎛️' },
            to: { key: 'league_driver', emoji: '🚇' },
        });
        // Победитель остался в той же лиге — поля нет
        expect(winner.leagueChanged).toBeUndefined();
        // Победа на границе сверху: 1599 (Диспетчер) + дельта => лига выше
        const c = await createUser('elo_league_c');
        const d = await createUser('elo_league_d');
        await run('UPDATE users SET rating = 1599, rating_games = 20 WHERE id = ?', [c]);
        await run('UPDATE users SET rating = 1200, rating_games = 20 WHERE id = ?', [d]);
        const res2 = await applyMatch(c, 5, d, 0);
        const up = res2.players[String(c)];
        expect(up.new).toBeGreaterThan(1599);
        expect(up.leagueChanged).toMatchObject({ direction: 'up', to: { key: 'league_station_master' } });
    });
});

describe('applyMatch: конкурентные матчи (FOR UPDATE, этап 2.5)', () => {
    test('параллельные матчи с общим игроком не затирают дельту друг друга', async () => {
        const a = await createUser('elo_race_a');
        const b = await createUser('elo_race_b');
        const c = await createUser('elo_race_c');
        // Игрок a одновременно завершает два матча: победа над b и поражение от c.
        // Раньше оба матча читали rating=1500 вне транзакции, и последний
        // записавший (абсолютное значение) затирал дельту первого: финал был
        // ровно 1520 или 1480. С FOR UPDATE второй матч ждёт блокировку и
        // считает от уже обновлённого рейтинга — итог строго внутри диапазона.
        await Promise.all([
            applyMatch(a, 5, b, 0),
            applyMatch(c, 5, a, 0),
        ]);

        const rowA = await get('SELECT rating, rating_games FROM users WHERE id = ?', [a]);
        expect(Number(rowA.rating_games)).toBe(2);
        expect(Number(rowA.rating)).toBeGreaterThan(1480);
        expect(Number(rowA.rating)).toBeLessThan(1520);

        // Записанные дельты согласованы с финальным рейтингом
        const hist = await new Promise((resolve, reject) => {
            db.all('SELECT delta FROM rating_history WHERE user_id = ?', [a], (err, rows) => err ? reject(err) : resolve(rows || []));
        });
        expect(hist).toHaveLength(2);
        const sum = hist.reduce((acc, r) => acc + Number(r.delta), 0);
        expect(Number(rowA.rating)).toBe(1500 + sum);

        // Соперники получили по одному матчу
        const rowB = await get('SELECT rating_games FROM users WHERE id = ?', [b]);
        const rowC = await get('SELECT rating_games FROM users WHERE id = ?', [c]);
        expect(Number(rowB.rating_games)).toBe(1);
        expect(Number(rowC.rating_games)).toBe(1);
    });

    test('параллельный абандон и матч с общим игроком тоже сериализуются', async () => {
        const a = await createUser('elo_race2_a');
        const b = await createUser('elo_race2_b');
        await Promise.all([
            applyMatch(a, 5, b, 0),
            new Promise((resolve, reject) => {
                ratingService.applyAbandonLoss(b, a, (err, res) => err ? reject(err) : resolve(res));
            }),
        ]);
        const rowA = await get('SELECT rating, rating_games FROM users WHERE id = ?', [a]);
        expect(Number(rowA.rating_games)).toBe(1); // a участвовал только в матче
        const rowB = await get('SELECT rating, rating_games FROM users WHERE id = ?', [b]);
        expect(Number(rowB.rating_games)).toBe(2); // матч + абандон
        // Итог b: поражение в матче и поражение абандоном — строго ниже базы,
        // но не «двойное затирание» (ровно -20 или -K абандона)
        expect(Number(rowB.rating)).toBeLessThan(1500);
        expect(Number(rowB.rating)).toBeGreaterThan(1440);
    });
});

// ──────────────────────────── P3-покрытие ядра ────────────────────────────
// Краевые случаи applyMatch, applyAbandonLoss, getRatingForUser,
// resetAllRatings. resetAllRatings объявлен ПОСЛЕДНИМ: он переписывает
// рейтинги всех пользователей тестовой базы.

describe('applyMatch: краевые случаи', () => {
    const call = (p1, s1, p2, s2) => new Promise((resolve, reject) => {
        ratingService.applyMatch(p1, s1, p2, s2, (err, res) => err ? reject(err) : resolve(res));
    });

    test('бот-матч и пустые id — null без обращения к БД', async () => {
        expect(await call('bot_cpu', 5, 7, 0)).toBeNull();
        expect(await call(null, 5, 7, 0)).toBeNull();
        expect(await call(7, 5, 'bot_cpu', 0)).toBeNull();
    });

    test('несуществующий участник — null', async () => {
        const a = await createUser('elo_missing_a');
        expect(await call(a, 5, 2147000000, 0)).toBeNull();
    });

    test('сбой транзакции доходит до колбэка как ошибка', async () => {
        const spy = jest.spyOn(db, 'transaction').mockImplementationOnce(() => Promise.reject(new Error('tx boom')));
        try {
            const res = await new Promise(resolve => {
                ratingService.applyMatch(1, 1, 2, 2, (err, r) => resolve({ err, r }));
            });
            expect(res.err).toBeTruthy();
            expect(res.r).toBeNull();
        } finally {
            spy.mockRestore();
        }
    });
});

describe('getRatingForUser', () => {
    test('обычный пользователь: рейтинг, пик, лига', async () => {
        const a = await createUser('elo_getrating');
        const res = await new Promise((resolve, reject) => {
            ratingService.getRatingForUser(a, (err, r) => err ? reject(err) : resolve(r));
        });
        expect(res.rating).toBe(1500);
        expect(res.peak).toBe(1500);
        expect(Number(res.games)).toBe(0);
        expect(String(res.leagueKey)).toMatch(/^league_/);
        expect(typeof res.leagueEmoji).toBe('string');
    });
    test('админ вне рейтинга, несуществующий — null', async () => {
        const admin = await createUser('elo_getrating_admin', 1);
        const resAdmin = await new Promise((resolve, reject) => {
            ratingService.getRatingForUser(admin, (err, r) => err ? reject(err) : resolve(r));
        });
        expect(resAdmin).toBeNull();
        const resMissing = await new Promise((resolve, reject) => {
            ratingService.getRatingForUser(2147000000, (err, r) => err ? reject(err) : resolve(r));
        });
        expect(resMissing).toBeNull();
    });
});

describe('applyAbandonLoss', () => {
    const abandon = (leaver, opp) => new Promise((resolve, reject) => {
        ratingService.applyAbandonLoss(leaver, opp, (err, res) => err ? reject(err) : resolve(res));
    });

    test('бот и пустой id — null', async () => {
        expect(await abandon('bot_cpu', 5)).toBeNull();
        expect(await abandon(null, 5)).toBeNull();
    });

    test('админ-участник — skipped, рейтинги не тронуты', async () => {
        const admin = await createUser('elo_ab_admin', 1);
        const user = await createUser('elo_ab_vs_admin');
        expect(await abandon(admin, user)).toEqual({ skipped: true });
        const row = await get('SELECT rating, rating_games FROM users WHERE id = ?', [user]);
        expect(Number(row.rating_games)).toBe(0);
    });

    test('поражение абандоном: −20, серия поражений, запись abandon', async () => {
        const l = await createUser('elo_ab_leaver');
        const o = await createUser('elo_ab_opp');
        // Оба 1550 (одна лига): exp 0.5, K=40 → −20, граница лиг не пересекается
        await run('UPDATE users SET rating = 1550 WHERE id = ?', [l]);
        await run('UPDATE users SET rating = 1550 WHERE id = ?', [o]);
        const res = await abandon(l, o);
        expect(res.new).toBe(1530);
        expect(res.delta).toBe(-20);
        expect(res.leagueChanged).toBeNull();
        const row = await get('SELECT rating, rating_games, rating_loss_streak, rating_win_streak FROM users WHERE id = ?', [l]);
        expect(Number(row.rating)).toBe(1530);
        expect(Number(row.rating_games)).toBe(1);
        expect(Number(row.rating_loss_streak)).toBe(1);
        expect(Number(row.rating_win_streak)).toBe(0);
        const hist = await get("SELECT result, opponent_id FROM rating_history WHERE user_id = ? ORDER BY id DESC LIMIT 1", [l]);
        expect(hist.result).toBe('abandon');
        expect(Number(hist.opponent_id)).toBe(o);
        // Соперник не получает ничего (анти-фарм согласованного дисконнекта)
        const rowO = await get('SELECT rating_games FROM users WHERE id = ?', [o]);
        expect(Number(rowO.rating_games)).toBe(0);
    });

    test('без соперника — поражение с exp 0.5', async () => {
        const l = await createUser('elo_ab_solo');
        const res = await abandon(l, undefined);
        expect(res.new).toBe(1480);
        const hist = await get("SELECT opponent_id FROM rating_history WHERE user_id = ? ORDER BY id DESC LIMIT 1", [l]);
        expect(hist.opponent_id).toBeNull();
    });

    test('пересечение границы лиг вниз фиксируется в результате', async () => {
        const l = await createUser('elo_ab_league');
        const o = await createUser('elo_ab_league_opp');
        // 1101 (conductor), K=24 (10 игр), серия поражений 1 → множитель 1.1:
        // дельта −2 → 1099 (passenger). Ровно на границе 1100 не остаётся.
        await run('UPDATE users SET rating = 1101, rating_games = 10, rating_loss_streak = 1 WHERE id = ?', [l]);
        await run('UPDATE users SET rating = 1500, rating_games = 10 WHERE id = ?', [o]);
        const res = await abandon(l, o);
        expect(res.new).toBe(1099);
        expect(res.leagueChanged).toEqual({
            direction: 'down',
            from: { key: 'league_conductor', emoji: '🎟️' },
            to: { key: 'league_passenger', emoji: '🎫' },
        });
    });
});

describe('getRatingForUser после матчей', () => {
    test('peak и games берутся из БД', async () => {
        const a = await createUser('elo_getrating2');
        await applyMatch(a, 5, await createUser('elo_getrating2_b'), 0);
        const res = await new Promise((resolve, reject) => {
            ratingService.getRatingForUser(a, (err, r) => err ? reject(err) : resolve(r));
        });
        expect(Number(res.games)).toBe(1);
        expect(res.rating).toBe(1520);
        expect(res.peak).toBe(1520);
    });
});

describe('resetAllRatings (полный сброс)', () => {
    test('все не-админы → 1500/0/0/0, админ не тронут', async () => {
        const a = await createUser('elo_reset_a');
        const b = await createUser('elo_reset_b');
        const admin = await createUser('elo_reset_admin', 1);
        await run('UPDATE users SET rating = 1600, rating_games = 5, rating_win_streak = 3 WHERE id = ?', [a]);
        await run('UPDATE users SET rating = 1200, rating_games = 2, rating_loss_streak = 2 WHERE id = ?', [b]);
        await run('UPDATE users SET rating = 999, rating_games = 4 WHERE id = ?', [admin]);

        await new Promise((resolve, reject) => {
            ratingService.resetAllRatings(err => err ? reject(err) : resolve());
        });

        for (const id of [a, b]) {
            const row = await get('SELECT rating, rating_games, rating_win_streak, rating_loss_streak FROM users WHERE id = ?', [id]);
            expect(Number(row.rating)).toBe(1500);
            expect(Number(row.rating_games)).toBe(0);
            expect(Number(row.rating_win_streak)).toBe(0);
            expect(Number(row.rating_loss_streak)).toBe(0);
        }
        const rowAdmin = await get('SELECT rating FROM users WHERE id = ?', [admin]);
        expect(Number(rowAdmin.rating)).toBe(999); // админ вне рейтинга
    });
});

// Пул закрываем один раз на весь файл: afterAll внутри describe сработал бы
// до тестов следующего describe и оставил бы их без соединений
afterAll(async () => {
    await db.end();
});
