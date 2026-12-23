'use strict';

// Аудит Memcoin-sweep (P2): единая формула ежедневного бонуса. WS-автоклейм
// (coinsService.checkAndAwardDailyBonus) раньше выдавал фиксированные 20 MC,
// а HTTP-клейм (routes/dailyReward.js) — base × clamp(streak, 1, 50):
// автоклейм «съедал» день до честного стрик-клейма. Теперь формулы совпадают.
// Плюс верхний кламп hintSettings.set (P3): админ-опечатка не должна
// ронять транзакцию финиша переполнением INT.

jest.mock('../../db', () => ({
    run: jest.fn(),
    get: jest.fn(),
    all: jest.fn(),
    type: 'mysql',
    transaction: jest.fn(),
    TxRejected: class TxRejected extends Error {}
}));
jest.mock('../../services/achievementService', () => ({ awardDailyAchievements: jest.fn(() => Promise.resolve()) }));
jest.mock('../../utils/helpers', () => ({
    // С аргументом — «вчера», без — «сегодня» (как вызывает bonus-логика)
    localDateString: jest.fn((d) => (d ? '2026-12-22' : '2026-12-23'))
}));
jest.mock('../../utils/logger', () => ({ warn: jest.fn(), error: jest.fn(), info: jest.fn() }));
// hintSettings НЕ мокаем: проверяем реальную формулу
// (DEFAULTS.daily_base_reward = 5) и реальный кламп set().

const db = require('../../db');
const coinsService = require('../../services/coinsService');

function makeTx(row) {
    return {
        get: jest.fn(async () => row),
        run: jest.fn(async () => ({ changes: 1 }))
    };
}

function runBonus(row) {
    const tx = makeTx(row);
    db.transaction.mockImplementation(fn => fn(tx));
    return new Promise(resolve => {
        coinsService.checkAndAwardDailyBonus('u1', null, (claimed) => resolve({ claimed, tx }));
    });
}

describe('checkAndAwardDailyBonus — формула base × clamp(streak, 1, 50)', () => {
    beforeEach(() => jest.clearAllMocks());

    test('стрик 7 (вчера получено, было 6) → 5 × 7 = 35 MC', async () => {
        const { tx } = await runBonus({ last_daily_bonus: '2026-12-22', daily_streak: 6 });
        expect(tx.run).toHaveBeenCalledWith(
            expect.stringContaining('UPDATE users SET last_daily_bonus'),
            ['2026-12-23', 7, 35, 'u1', '2026-12-23']
        );
    });

    test('разрыв стрика (последний клейм позавчера) → streak 1 → 5 MC', async () => {
        const { tx } = await runBonus({ last_daily_bonus: '2026-12-20', daily_streak: 9 });
        expect(tx.run).toHaveBeenCalledWith(
            expect.any(String),
            ['2026-12-23', 1, 5, 'u1', '2026-12-23']
        );
    });

    test('длинный стрик клампится на 50: 61-й день → 5 × 50 = 250 MC', async () => {
        const { tx } = await runBonus({ last_daily_bonus: '2026-12-22', daily_streak: 60 });
        expect(tx.run).toHaveBeenCalledWith(
            expect.any(String),
            ['2026-12-23', 61, 250, 'u1', '2026-12-23']
        );
    });

    test('уже получено сегодня → клейма нет', async () => {
        const { claimed, tx } = await runBonus({ last_daily_bonus: '2026-12-23', daily_streak: 3 });
        expect(claimed).toBe(false);
        expect(tx.run).not.toHaveBeenCalled();
    });
});

describe('hintSettings.set — верхний/нижний кламп', () => {
    const hintSettings = require('../../services/hintSettings');

    test('значение выше 1 000 000 клампится (переполнение INT в балансе невозможно)', () => {
        db.run.mockImplementation((sql, params, cb) => { if (cb) cb(null); });
        hintSettings.set({ win_coins_base: 3000000000 }, () => {});
        // Параметры db.run: [key, String(v)] — значение вторым элементом
        const call = db.run.mock.calls.find(c => c[1][0] === 'win_coins_base');
        expect(call).toBeDefined();
        expect(call[1][1]).toBe('1000000');
    });

    test('отрицательное значение клампится в 0', () => {
        hintSettings.set({ hint_limit: -5 }, () => {});
        const call = db.run.mock.calls.filter(c => c[1][0] === 'hint_limit').pop();
        expect(call[1][1]).toBe('0');
    });

    test('неизвестный ключ игнорируется', () => {
        const before = db.run.mock.calls.length;
        hintSettings.set({ evil_key: 42 }, () => {});
        expect(db.run.mock.calls.length).toBe(before);
    });
});
