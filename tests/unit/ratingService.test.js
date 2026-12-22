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

// Пул закрываем один раз на весь файл: afterAll внутри describe сработал бы
// до тестов следующего describe и оставил бы их без соединений
afterAll(async () => {
    await db.end();
});
