'use strict';

// Exactly-once запись финиша (аудит 4, P1): finish_key уникален в
// game_history (миграция 006). Повторная попытка записи того же финиша —
// штатный сценарий durable-журнала после краша между коммитом и снятием
// строки — обязана вернуть существующую игру БЕЗ повторных начислений:
// ни второй строки истории, ни второй награды, ни второго Elo.

const db = require('../../db');
const { addGameResult } = require('../../services/gameHistory');

function run(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, function (err) { err ? reject(err) : resolve(this); });
    });
}
const getP = (sql, params = []) => new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => err ? reject(err) : resolve(row || null));
});
const addGame = data => new Promise((resolve, reject) => {
    addGameResult(data, (err, res) => err ? reject(err) : resolve(res));
});

const KEY = 'jk_' + Date.now() + '_dup';
let userA, userB;

beforeAll(async () => {
    userA = (await run("INSERT INTO users (username, password, coins, rating) VALUES ('fk_player_a', 'x', 0, 1500)")).lastID;
    userB = (await run("INSERT INTO users (username, password, coins, rating) VALUES ('fk_player_b', 'x', 0, 1500)")).lastID;
});

afterAll(async () => {
    // users каскадом чистит coin_awards/rating_history; история — по ключу
    await run('DELETE FROM game_history WHERE finish_key = ?', [KEY]);
    await run('DELETE FROM users WHERE id IN (?, ?)', [userA, userB]);
});

test('повтор addGameResult с тем же finishKey не дублирует ничего', async () => {
    const payload = {
        player1Id: userA, player2Id: userB,
        player1Name: 'A', player2Name: 'B',
        player1Score: 7, player2Score: 3,
        category: 'fkdup_' + Date.now(), isBotGame: false,
        failedFlips: 0, maxCombo: 2, gridSize: 6,
        rewards: [
            { userId: userA, amount: 30, reason: 'win' },
            { userId: userB, amount: 10, reason: 'loss' },
        ],
        rating: { p1Id: userA, p1Score: 7, p2Id: userB, p2Score: 3 },
        finishKey: KEY,
    };

    const first = await addGame(payload);
    expect(first.duplicate).toBeUndefined();
    expect(first.coins).toHaveLength(2); // обе награды начислены

    // Краш-сценарий журнала: транзакция закоммичена, строка с журнала ещё
    // не снята, процесс перезапустился и повторяет попытку
    const second = await addGame(payload);
    expect(second.duplicate).toBe(true);
    expect(second.gameId).toBe(first.gameId);
    expect(second.coins).toEqual([]); // повторных начислений нет

    const rows = await getP('SELECT COUNT(*) AS c FROM game_history WHERE finish_key = ?', [KEY]);
    expect(Number(rows.c)).toBe(1);

    const ref1 = await getP('SELECT COUNT(*) AS c FROM coin_awards WHERE ref = ?', ['game_' + first.gameId]);
    expect(Number(ref1.c)).toBe(2); // ровно по одной награде на игрока

    // Баланс соответствует ОДНОМУ начислению, а не двум
    const a = await getP('SELECT coins FROM users WHERE id = ?', [userA]);
    expect(Number(a.coins)).toBe(30);
});
