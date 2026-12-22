'use strict';

// Единая транзакция финиша матча (пакет 6, аудит P2): история матча, награды,
// Elo, серии и лидерборд фиксируются ОДНИМ коммитом в addGameResult.
// Тест 1 — happy path: все пять следствий финиша видны в БД согласованно.
// Тест 2 — сбой в середине транзакции (out-of-range score в лидерборде,
// STRICT_TRANS_TABLES) откатывает ВСЁ: нет истории, наград, дельт рейтинга.

const db = require('../../db');
const gameHistory = require('../../services/gameHistory');

const run = (sql, params = []) => new Promise((resolve, reject) => {
    db.run(sql, params, function (err) { err ? reject(err) : resolve(this); });
});
const get = (sql, params = []) => new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => err ? reject(err) : resolve(row));
});
const all = (sql, params = []) => new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => err ? reject(err) : resolve(rows || []));
});

const addGame = data => new Promise((resolve, reject) => {
    gameHistory.addGameResult(data, (err, res) => err ? reject(err) : resolve(res));
});

const suffix = Date.now();
let u1, u2;

beforeAll(async () => {
    await db.waitForReady();
    u1 = (await run(`INSERT INTO users (username, password) VALUES ('fa_a_${suffix}', 'x')`)).lastID;
    u2 = (await run(`INSERT INTO users (username, password) VALUES ('fa_b_${suffix}', 'x')`)).lastID;
});

afterAll(async () => {
    // users каскадом чистит leaderboard/инвентарь; остальное добираем вручную
    await run('DELETE FROM users WHERE id IN (?, ?)', [u1, u2]).catch(() => {});
    await run("DELETE FROM game_history WHERE category LIKE 'fa_tx_%'").catch(() => {});
    await run('DELETE FROM coin_awards WHERE user_id IN (?, ?)', [u1, u2]).catch(() => {});
    await run('DELETE FROM rating_history WHERE user_id IN (?, ?)', [u1, u2]).catch(() => {});
    await db.end();
});

describe('финиш матча — одна транзакция (аудит P2)', () => {
    test('happy path: история + награды + Elo + серии + лидерборд одним коммитом', async () => {
        const res = await addGame({
            player1Id: u1, player2Id: u2,
            player1Name: `fa_a_${suffix}`, player2Name: `fa_b_${suffix}`,
            player1Score: 5, player2Score: 2,
            category: 'fa_tx_ok', isBotGame: false, gridSize: 6,
            rewards: [
                { userId: u1, amount: 30, reason: 'win' },
                { userId: u2, amount: 10, reason: 'loss' },
            ],
            rating: { p1Id: u1, p1Score: 5, p2Id: u2, p2Score: 2 },
            leaderboard: [
                { userId: u1, score: 5 },
                { userId: u2, score: 2 },
            ],
        });
        expect(res.gameId).toBeGreaterThan(0);

        // Elo: равные рейтинги (1500), K=40 в калибровке → дельты ±20
        const r1 = res.ratings[String(u1)];
        const r2 = res.ratings[String(u2)];
        expect(r1.new).toBe(1520);
        expect(r1.delta).toBe(20);
        expect(r1.winStreak).toBe(1);
        expect(r2.new).toBe(1480);
        expect(r2.delta).toBe(-20);

        // Серии побед (отдельно от рейтинговых стриков)
        expect(Number(res.streaks[String(u1)])).toBe(1);
        expect(Number(res.streaks[String(u2)])).toBe(0);

        // Награды обоих игроков ушли в событие coinsUpdate
        expect(res.coins).toHaveLength(2);

        const [h1, h2] = await all('SELECT rating, rating_games, rating_win_streak, rating_loss_streak, win_streak, best_streak, coins FROM users WHERE id IN (?, ?) ORDER BY id', [u1, u2]);
        expect(Number(h1.rating)).toBe(1520);
        expect(Number(h1.rating_games)).toBe(1);
        expect(Number(h1.rating_win_streak)).toBe(1);
        expect(Number(h1.win_streak)).toBe(1);
        expect(Number(h1.best_streak)).toBe(1);
        expect(Number(h1.coins)).toBe(30);
        expect(Number(h2.rating)).toBe(1480);
        expect(Number(h2.rating_loss_streak)).toBe(1);
        expect(Number(h2.win_streak)).toBe(0);
        expect(Number(h2.coins)).toBe(10);

        const hist = await get('SELECT winner_id, is_bot_game, player1_score, player2_score FROM game_history WHERE id = ?', [res.gameId]);
        expect(Number(hist.winner_id)).toBe(u1);
        expect(Number(hist.is_bot_game)).toBe(0);
        expect(Number(hist.player1_score)).toBe(5);

        const awards = await all('SELECT user_id, amount FROM coin_awards WHERE ref = ?', ['game_' + res.gameId]);
        expect(awards).toHaveLength(2);

        const lb = await all("SELECT user_id, username, score FROM leaderboard WHERE category = 'fa_tx_ok' ORDER BY score DESC");
        expect(lb).toHaveLength(2);
        expect(Number(lb[0].user_id)).toBe(u1);
        expect(lb[0].username).toBe(`fa_a_${suffix}`);
        expect(Number(lb[0].score)).toBe(5);
        expect(Number(lb[1].score)).toBe(2);

        const rh = await all('SELECT id FROM rating_history WHERE user_id IN (?, ?)', [u1, u2]);
        expect(rh).toHaveLength(2);
    });

    test('сбой в середине транзакции откатывает всё разом', async () => {
        // 5 млрд не влезает в leaderboard.score int(11): STRICT_TRANS_TABLES
        // роняет INSERT уже ПОСЛЕ истории, наград и Elo — откат обязан убрать
        // и их тоже. В старой схеме (финиши из трёх транзакций) остались бы
        // «награды и Elo без истории матча».
        await expect(addGame({
            player1Id: u1, player2Id: u2,
            player1Name: `fa_a_${suffix}`, player2Name: `fa_b_${suffix}`,
            player1Score: 3, player2Score: 1,
            category: 'fa_tx_rb', isBotGame: false, gridSize: 6,
            rewards: [{ userId: u1, amount: 30, reason: 'win' }],
            rating: { p1Id: u1, p1Score: 3, p2Id: u2, p2Score: 1 },
            leaderboard: [{ userId: u1, score: 5000000000 }],
        })).rejects.toThrow(/out of range/i);

        const junk = await get("SELECT COUNT(*) AS c FROM game_history WHERE category = 'fa_tx_rb'");
        expect(Number(junk.c)).toBe(0);
        const lbJunk = await get("SELECT COUNT(*) AS c FROM leaderboard WHERE category = 'fa_tx_rb'");
        expect(Number(lbJunk.c)).toBe(0);
        const awardsJunk = await get("SELECT COUNT(*) AS c FROM coin_awards WHERE reason = 'win' AND user_id = ? AND amount = 30 AND ref LIKE 'game_%'", [u1]);
        expect(Number(awardsJunk.c)).toBe(1); // только награда из happy path

        // Рейтинг и баланс не сдвинулись со значений happy path
        const row = await get('SELECT rating, rating_games, coins, win_streak FROM users WHERE id = ?', [u1]);
        expect(Number(row.rating)).toBe(1520);
        expect(Number(row.rating_games)).toBe(1);
        expect(Number(row.coins)).toBe(30);
        expect(Number(row.win_streak)).toBe(1);
    });
});

// Стресс (аудит P3): залп финишей с общим игроком. FOR UPDATE сериализует
// дельты, а порядок блокировок (X-замок строки первым в awardInTx, далее
// ORDER BY id в Elo) исключает lock-upgrade дедлок — ни один финиш не падает,
// ни одна дельта не теряется. Регрессия: раньше два параллельных финиша с
// общим участником взаимно дедлоковались (S-замок FK + X-апгрейд UPDATE).
describe('параллельные финиши с общим игроком (стресс P3)', () => {
    test('8 залпом: все дошли, счётчик игрока сходится с журналом дельт', async () => {
        const u3 = (await run(`INSERT INTO users (username, password) VALUES ('fa_c_${suffix}', 'x')`)).lastID;
        try {
            const mk = p2 => ({
                player1Id: u1, player2Id: p2,
                player1Name: `fa_a_${suffix}`, player2Name: p2 === u2 ? `fa_b_${suffix}` : `fa_c_${suffix}`,
                player1Score: 5, player2Score: 2,
                category: p2 === u2 ? 'fa_tx_par_b' : 'fa_tx_par_a',
                isBotGame: false, gridSize: 6,
                rewards: [
                    { userId: u1, amount: 30, reason: 'win' },
                    { userId: p2, amount: 10, reason: 'loss' },
                ],
                rating: { p1Id: u1, p1Score: 5, p2Id: p2, p2Score: 2 },
                leaderboard: [{ userId: u1, score: 5 }, { userId: p2, score: 2 }],
            });
            // addGame режектится при ошибке — Promise.all падает от любого
            // дедлока, т.е. тест требует НУЛЕВЫХ сбоев в залпе
            const results = await Promise.all(Array.from({ length: 8 }, (_, i) =>
                addGame(mk(i % 2 ? u2 : u3))));

            expect(results).toHaveLength(8);
            const rowA = await get('SELECT rating, rating_games FROM users WHERE id = ?', [u1]);
            // 9 = 1 матч из happy path + 8 залпа; ни одного потерянного апдейта
            expect(Number(rowA.rating_games)).toBe(9);
            const deltas = await all('SELECT delta FROM rating_history WHERE user_id = ?', [u1]);
            expect(deltas).toHaveLength(9);
            const sum = deltas.reduce((s, r) => s + Number(r.delta), 0);
            // Инвариант: рейтинг = база 1500 + сумма ВСЕХ дельт журнала
            // (консистентность FOR UPDATE: ничего не потеряно, ничего не задвоено)
            expect(Number(rowA.rating)).toBe(1500 + sum);
            const [g2, g3] = await all('SELECT rating_games FROM users WHERE id IN (?, ?) ORDER BY id', [u2, u3]);
            expect(Number(g2.rating_games)).toBe(5); // 1 из happy path + 4 параллельных
            expect(Number(g3.rating_games)).toBe(4);
        } finally {
            // Локальная уборка третьего участника (afterAll чистит u1/u2)
            await run('DELETE FROM coin_awards WHERE user_id = ?', [u3]).catch(() => {});
            await run('DELETE FROM rating_history WHERE user_id = ?', [u3]).catch(() => {});
            await run('DELETE FROM users WHERE id = ?', [u3]).catch(() => {});
        }
    });
});
