'use strict';

// Идемпотентность наград (этап 2.3): журнал coin_awards с UNIQUE(user_id, ref).
// Повторное начисление того же события не меняет баланс; награда за матч
// выдаётся в транзакции addGameResult — запись матча и монеты атомарны.

const db = require('../../db');
const coinsService = require('../../services/coinsService');
const gameHistory = require('../../services/gameHistory');

function run(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, function (err) { err ? reject(err) : resolve(this); });
    });
}

function get(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.get(sql, params, (err, row) => err ? reject(err) : resolve(row));
    });
}

// tx-обёртка для прямых вызовов awardInTx
function inTx(fn) {
    return db.transaction(tx => fn(tx));
}

function addGame(data) {
    return new Promise((resolve, reject) => {
        gameHistory.addGameResult(data, (err, res) => err ? reject(err) : resolve(res));
    });
}

let uid = null;
// Уникальные для прогона рефы: журнал может переживать прошлые прогоны
// (глобальная очистка его чистит, но id пользователей растут от прогона
// к прогону — не полагаемся на это)
const REF = 't' + Date.now() + '_' + Math.floor(Math.random() * 1e9);

beforeAll(async () => {
    await db.waitForReady();
    const res = await run("INSERT INTO users (username, password, coins) VALUES ('ledger_a', 'x', 1000)");
    uid = res.lastID;
});

afterAll(async () => {
    await run('DELETE FROM users WHERE id = ?', [uid]).catch(() => {});
    await db.end();
});

describe('coinsService.awardInTx: журнал начислений', () => {
    test('начисление по рефу фиксируется в журнале', async () => {
        const r1 = await inTx(tx => coinsService.awardInTx(tx, uid, 50, 'win', REF + '_a'));
        expect(r1.awarded).toBe(true);
        expect(r1.balance).toBe(1050);
        const row = await get('SELECT amount, reason FROM coin_awards WHERE user_id = ? AND ref = ?', [uid, REF + '_a']);
        expect(Number(row.amount)).toBe(50);
        expect(row.reason).toBe('win');
    });

    test('повтор того же рефa — no-op: баланс и журнал не меняются', async () => {
        const r2 = await inTx(tx => coinsService.awardInTx(tx, uid, 50, 'win', REF + '_a'));
        expect(r2.awarded).toBe(false);
        expect(r2.balance).toBe(1050);
        const cnt = await get('SELECT COUNT(*) AS c FROM coin_awards WHERE user_id = ? AND ref = ?', [uid, REF + '_a']);
        expect(Number(cnt.c)).toBe(1);
    });

    test('другой реф начисляется поверх', async () => {
        const r3 = await inTx(tx => coinsService.awardInTx(tx, uid, 30, 'draw', REF + '_b'));
        expect(r3.awarded).toBe(true);
        expect(r3.balance).toBe(1080);
    });

    test('невалидная сумма и bot_cpu не начисляются вовсе', async () => {
        const r4 = await inTx(tx => coinsService.awardInTx(tx, uid, -5, 'win', REF + '_c'));
        expect(r4.awarded).toBe(false);
        const r5 = await inTx(tx => coinsService.awardInTx(tx, 'bot_cpu', 50, 'win', REF + '_d'));
        expect(r5.awarded).toBe(false);
    });
});

describe('coinsService.awardCoins: публичный API с рефом', () => {
    test('начисляет один раз, повторный вызов с тем же рефом игнорирует', async () => {
        await coinsService.awardCoins(uid, 40, null, 'win', REF + '_e');
        expect(await get('SELECT coins FROM users WHERE id = ?', [uid])).toEqual({ coins: 1120 });
        const cnt = await get('SELECT COUNT(*) AS c FROM coin_awards WHERE user_id = ? AND ref = ?', [uid, REF + '_e']);
        expect(Number(cnt.c)).toBe(1);

        await coinsService.awardCoins(uid, 40, null, 'win', REF + '_e');
        expect(await get('SELECT coins FROM users WHERE id = ?', [uid])).toEqual({ coins: 1120 });
    });

    test('без рефa поведение прежнее (всегда начисляет)', async () => {
        await coinsService.awardCoins(uid, 10, null, 'combo_2');
        await coinsService.awardCoins(uid, 10, null, 'combo_2');
        expect(await get('SELECT coins FROM users WHERE id = ?', [uid])).toEqual({ coins: 1140 });
    });
});

describe('addGameResult: матч + награды одной транзакцией', () => {
    test('запись матча и награда фиксируются вместе, реф = id матча', async () => {
        const res = await addGame({
            player1Id: uid, player2Id: null,
            player1Name: 'ledger_a', player2Name: 'BOT',
            player1Score: 5, player2Score: 2,
            category: 'stars', isBotGame: true, gridSize: 6,
            rewards: [{ userId: uid, amount: 30, reason: 'win' }]
        });
        expect(res.gameId).toBeGreaterThan(0);
        expect(res.coins).toEqual([{ userId: uid, balance: 1170, delta: 30, reason: 'win' }]);

        const game = await get('SELECT winner_id, is_bot_game FROM game_history WHERE id = ?', [res.gameId]);
        expect(Number(game.winner_id)).toBe(uid);
        expect(Number(game.is_bot_game)).toBe(1);

        const ledger = await get('SELECT amount, reason FROM coin_awards WHERE user_id = ? AND ref = ?', [uid, 'game_' + res.gameId]);
        expect(Number(ledger.amount)).toBe(30);
    });

    test('повторное начисление по рефу существующего матча невозможно', async () => {
        // Сценарий recovery-скрипта: награда за уже записанный матч.
        const res = await addGame({
            player1Id: uid, player2Id: null,
            player1Name: 'ledger_a', player2Name: 'BOT',
            player1Score: 9, player2Score: 0,
            category: 'stars', isBotGame: true, gridSize: 6,
            rewards: [{ userId: uid, amount: 30, reason: 'win' }]
        });
        expect(res.coins).toEqual([{ userId: uid, balance: 1200, delta: 30, reason: 'win' }]);

        const retry = await inTx(tx => coinsService.awardInTx(tx, uid, 30, 'win', 'game_' + res.gameId));
        expect(retry.awarded).toBe(false);
        expect(retry.balance).toBe(1200);
    });

    test('награда несуществующему пользователю не рвёт транзакцию матча', async () => {
        // INSERT IGNORE приглушает и FK-ошибку: строка журнала не пишется,
        // начисления нет, но матч и вторая награда фиксируются
        const res = await addGame({
            player1Id: uid, player2Id: null,
            player1Name: 'ledger_a', player2Name: 'BOT',
            player1Score: 3, player2Score: 1,
            category: 'stars', isBotGame: true, gridSize: 6,
            rewards: [
                { userId: 99999999, amount: 99, reason: 'win' },
                { userId: uid, amount: 30, reason: 'win' },
            ]
        });
        expect(res.coins).toEqual([{ userId: uid, balance: 1230, delta: 30, reason: 'win' }]);
        const game = await get('SELECT id FROM game_history WHERE id = ?', [res.gameId]);
        expect(game).not.toBeNull();
    });

    test('без rewards — прежнее поведение: матч записан, монеты не тронуты', async () => {
        const res = await addGame({
            player1Id: uid, player2Id: null,
            player1Name: 'ledger_a', player2Name: 'BOT',
            player1Score: 1, player2Score: 5,
            category: 'stars', isBotGame: true, gridSize: 6
        });
        expect(res.coins).toEqual([]);
        expect(await get('SELECT coins FROM users WHERE id = ?', [uid])).toEqual({ coins: 1230 });
        const cnt = await get('SELECT COUNT(*) AS c FROM coin_awards WHERE ref = ?', ['game_' + res.gameId]);
        expect(Number(cnt.c)).toBe(0);
    });
});
