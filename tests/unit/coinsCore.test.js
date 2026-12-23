'use strict';

// Ядро кошелька (P3-покрытие ядра): getCoins/spendCoins/giftCoins/awardCoins/
// checkAndAwardDailyBonus. Все операции атомарны, не уводят баланс в минус,
// а подарок несуществующему получателю откатывается целиком (TxRejected).

jest.mock('../../services/achievementService', () => ({
    awardDailyAchievements: jest.fn().mockResolvedValue(undefined),
}));

const db = require('../../db');
const coinsService = require('../../services/coinsService');
const { localDateString } = require('../../utils/helpers');

const run = (sql, params = []) => new Promise((resolve, reject) => {
    db.run(sql, params, function (err) { err ? reject(err) : resolve(this); });
});
const get = (sql, params = []) => new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => err ? reject(err) : resolve(row));
});

const coins = userId => new Promise((resolve, reject) => {
    coinsService.getCoins(userId, (err, balance) => err ? reject(err) : resolve(balance));
});
const spend = (userId, amount) => new Promise((resolve, reject) => {
    coinsService.spendCoins(userId, amount, (err, res) => err ? reject(err) : resolve(res));
});
const gift = (from, to, amount) => new Promise((resolve, reject) => {
    coinsService.giftCoins(from, to, amount, (err, res) => err ? reject(err) : resolve(res));
});
const bonus = userId => new Promise((resolve) => {
    coinsService.checkAndAwardDailyBonus(userId, null, resolve);
});

// Для тестов путей сбоя: сервис при ошибке транзакции передаёт в колбэк
// И err, И graceful-результат ({ ok: false, reason: 'db_error' }) — берём
// только результат, чтобы проверить контракт, а не проброс исключения.
const spendRaw = (userId, amount) => new Promise(resolve => {
    coinsService.spendCoins(userId, amount, (_err, res) => resolve(res));
});
const giftRaw = (from, to, amount) => new Promise(resolve => {
    coinsService.giftCoins(from, to, amount, (_err, res) => resolve(res));
});

const REF = 'cc' + Date.now() + '_' + Math.floor(Math.random() * 1e9);
let rich, poor, fresh;

beforeAll(async () => {
    await db.waitForReady();
    rich = (await run(`INSERT INTO users (username, password, coins) VALUES ('cc_rich_${REF}', 'x', 500)`)).lastID;
    poor = (await run(`INSERT INTO users (username, password, coins) VALUES ('cc_poor_${REF}', 'x', 100)`)).lastID;
    fresh = (await run(`INSERT INTO users (username, password, coins) VALUES ('cc_fresh_${REF}', 'x', 0)`)).lastID;
});

afterAll(async () => {
    await run('DELETE FROM users WHERE id IN (?, ?, ?)', [rich, poor, fresh]).catch(() => {});
    await db.end();
});

describe('getCoins', () => {
    test('возвращает баланс пользователя', async () => {
        expect(await coins(rich)).toBe(500);
    });
    test('неизвестный пользователь — 0', async () => {
        expect(await coins(2147000000)).toBe(0);
    });
});

describe('spendCoins', () => {
    test('успешное списание возвращает новый баланс', async () => {
        expect(await spend(rich, 200)).toEqual({ ok: true, newBalance: 300 });
        expect(await coins(rich)).toBe(300);
    });
    test('нехватка средств — not_enough, баланс не тронут', async () => {
        expect(await spend(rich, 100000)).toEqual({ ok: false, reason: 'not_enough' });
        expect(await coins(rich)).toBe(300);
    });
    test('несуществующий пользователь — not_enough', async () => {
        expect(await spend(2147000000, 1)).toEqual({ ok: false, reason: 'not_enough' });
    });
    test.each([0, -5, NaN, 1.5])('невалидная сумма %p — invalid', async (amount) => {
        expect(await spend(rich, amount)).toEqual({ ok: false, reason: 'invalid' });
    });
    test('bot_cpu — invalid', async () => {
        expect(await spend('bot_cpu', 10)).toEqual({ ok: false, reason: 'invalid' });
    });
});

describe('giftCoins', () => {
    test('успешный перевод меняет оба баланса одной транзакцией', async () => {
        const res = await gift(rich, poor, 60);
        expect(res).toEqual({ ok: true, senderCoins: 240, receiverCoins: 160 });
    });
    test.each([
        ['самому себе', 'self'],
    ])('%s — invalid', async (_name, kind) => {
        expect(await gift(rich, kind === 'self' ? rich : poor, 10)).toEqual({ ok: false, reason: 'invalid' });
    });
    test.each([0, -1, 1001, 2.5])('невалидная сумма %p — invalid', async (amount) => {
        expect(await gift(rich, poor, amount)).toEqual({ ok: false, reason: 'invalid' });
    });
    test('нехватка средств у отправителя — not_enough', async () => {
        // 900 в пределах GIFT_MAX (1000), но больше баланса poor
        expect(await gift(poor, rich, 900)).toEqual({ ok: false, reason: 'not_enough' });
        expect(await coins(poor)).toBe(160);
    });
    test('несуществующий получатель — unknown_receiver, монеты не пропадают', async () => {
        const before = await coins(rich);
        expect(await gift(rich, 2147000000, 25)).toEqual({ ok: false, reason: 'unknown_receiver' });
        expect(await coins(rich)).toBe(before); // откат вернул списание
    });
});

describe('awardCoins (публичная обёртка)', () => {
    test('сбой транзакции глотается с логом, баланс не меняется', async () => {
        const before = await coins(rich);
        // Объект в параметрах подключения роняет запрос mysql2 — путь .catch
        await expect(coinsService.awardCoins({ broken: true }, 10, null, 'win', REF + '_bad'))
            .resolves.toBeUndefined();
        expect(await coins(rich)).toBe(before);
    });
});

// Аудит Memcoin-sweep (P2): бонус унифицирован с routes/dailyReward.js —
// base × clamp(streak, 1, 50). В тестовой БД server_settings пусты, поэтому
// base = 5 (DEFAULTS.daily_base_reward) — ожидания ниже пересчитаны.
describe('checkAndAwardDailyBonus', () => {
    test('первое получение: claimed, +5 (base × серия 1), серия 1', async () => {
        expect(await bonus(fresh)).toBe(true);
        const row = await get('SELECT coins, daily_streak, last_daily_bonus FROM users WHERE id = ?', [fresh]);
        expect(Number(row.coins)).toBe(5);
        expect(Number(row.daily_streak)).toBe(1);
        expect(row.last_daily_bonus).toBe(localDateString());
    });
    test('повтор в тот же день — отказ', async () => {
        expect(await bonus(fresh)).toBe(false);
        expect(Number((await get('SELECT coins FROM users WHERE id = ?', [fresh])).coins)).toBe(5);
    });
    test('продолжение серии (вчера) — streak +1', async () => {
        await run('UPDATE users SET last_daily_bonus = ?, daily_streak = 3 WHERE id = ?',
            [localDateString(new Date(Date.now() - 86400000)), fresh]);
        expect(await bonus(fresh)).toBe(true);
        const row = await get('SELECT coins, daily_streak FROM users WHERE id = ?', [fresh]);
        expect(Number(row.daily_streak)).toBe(4);
        // 5 + 5×4 = 25: base × серия 4 (унифицировано с dailyReward.js)
        expect(Number(row.coins)).toBe(25);
    });
    test('пропуск дня — серия сбрасывается в 1', async () => {
        await run('UPDATE users SET last_daily_bonus = ?, daily_streak = 7 WHERE id = ?',
            [localDateString(new Date(Date.now() - 5 * 86400000)), fresh]);
        expect(await bonus(fresh)).toBe(true);
        const row = await get('SELECT coins, daily_streak FROM users WHERE id = ?', [fresh]);
        expect(Number(row.daily_streak)).toBe(1);
        // 5 + 20 + 5 = 30: серия 1, серия 4, сброс (base = 5)
        expect(Number(row.coins)).toBe(30);
    });
    test('bot_cpu — отказ без запросов', async () => {
        expect(await bonus('bot_cpu')).toBe(false);
    });
    test('сбой начисления достижений не ломает бонус (cb(true))', async () => {
        const ach = require('../../services/achievementService');
        await run('UPDATE users SET last_daily_bonus = ?, daily_streak = 2 WHERE id = ?',
            [localDateString(new Date(Date.now() - 86400000)), fresh]);
        ach.awardDailyAchievements.mockRejectedValueOnce(new Error('ach down'));
        expect(await bonus(fresh)).toBe(true); // .catch всё равно отдаёт успех
    });
});

describe('устойчивость к сбоям транзакций', () => {
    test('awardCoins: сбой глотается с логом', async () => {
        const spy = jest.spyOn(db, 'transaction').mockImplementationOnce(() => Promise.reject(new Error('db down')));
        try {
            await expect(coinsService.awardCoins(rich, 10, null, 'win', REF + '_dbfail')).resolves.toBeUndefined();
        } finally {
            spy.mockRestore();
        }
    });
    test('spendCoins: сбой — db_error', async () => {
        const spy = jest.spyOn(db, 'transaction').mockImplementationOnce(() => Promise.reject(new Error('db down')));
        try {
            expect(await spendRaw(rich, 10)).toEqual({ ok: false, reason: 'db_error' });
        } finally {
            spy.mockRestore();
        }
    });
    test('giftCoins: сбой — db_error', async () => {
        const spy = jest.spyOn(db, 'transaction').mockImplementationOnce(() => Promise.reject(new Error('db down')));
        try {
            expect(await giftRaw(rich, poor, 10)).toEqual({ ok: false, reason: 'db_error' });
        } finally {
            spy.mockRestore();
        }
    });
});
