'use strict';

const db = require('../../db');
const coinsService = require('../../services/coinsService');
const shopService = require('../../services/shopService');

const run = (sql, params = []) => new Promise((resolve, reject) => {
    db.run(sql, params, function(err) {
        if (err) reject(err);
        else resolve(this);
    });
});

const get = (sql, params = []) => new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => err ? reject(err) : resolve(row));
});

let testUserId;

const claimFixedDaily = () => new Promise(resolve => {
    coinsService.checkAndAwardDailyBonus(testUserId, null, resolve);
});

const buyItem = () => new Promise(resolve => {
    shopService.buyItem(testUserId, 'concurrency_item', (_, result) => resolve(result));
});

describe('coin operations under concurrent requests', () => {
    beforeAll(async () => {
        await new Promise(resolve => setTimeout(resolve, 250));
        const inserted = await run("INSERT INTO users (username, password, coins) VALUES ('concurrency-user', 'test', 10000)");
        testUserId = inserted.lastID;
        await run(
            "INSERT INTO shop_items (item_key, category, name, price_mc, rarity, preview_data, is_active) VALUES ('concurrency_item', 'card_skin', 'Concurrency Item', 150, 'rare', '{}', 1)"
        );
    });

    test('daily reward is issued exactly once across 100 requests', async () => {
        const results = await Promise.all(Array.from({ length: 100 }, claimFixedDaily));
        const user = await get('SELECT coins FROM users WHERE id = ?', [testUserId]);
        expect(results.filter(Boolean)).toHaveLength(1);
        // 5 coins (base × серия 1 — единая формула с routes/dailyReward.js)
        // + 30 for daily_devotee.
        expect(user.coins).toBe(10035);
    });

    test('a shop item is purchased exactly once across 100 requests', async () => {
        const results = await Promise.all(Array.from({ length: 100 }, buyItem));
        const user = await get('SELECT coins FROM users WHERE id = ?', [testUserId]);
        const inventory = await get(
            'SELECT COUNT(*) AS count FROM user_inventory WHERE user_id = ? AND item_key = ?',
            [testUserId, 'concurrency_item']
        );
        expect(results.filter(result => result.ok)).toHaveLength(1);
        // 10000 + 35 (daily 5 + achievement 30) − 150 (item) = 9885
        expect(user.coins).toBe(9885);
        expect(inventory.count).toBe(1);
    });

    test('параллельные начисления одному пользователю — без дедлока и потерь', async () => {
        // Регрессия lock-upgrade дедлока: INSERT IGNORE в coin_awards брал
        // S-замок на строку users (проверка FK), UPDATE users ждал апгрейда
        // до X — две параллельные транзакции взаимно блокировались, одна
        // гибла и начисление терялось. Теперь FOR UPDATE берёт X первым.
        const before = await get('SELECT coins FROM users WHERE id = ?', [testUserId]);
        const ref = 'dlreg_' + Date.now();
        const awards = Array.from({ length: 6 }, (_, i) => new Promise(resolve => {
            coinsService.awardCoins(testUserId, 5, null, 'test', `${ref}_${i}`).then(resolve, resolve);
        }));
        await Promise.all(awards);
        const after = await get('SELECT coins FROM users WHERE id = ?', [testUserId]);
        // Все 6 начислений дошли: ни одного погибшего в дедлоке
        expect(Number(after.coins) - Number(before.coins)).toBe(30);
        const used = await get('SELECT COUNT(*) AS count FROM coin_awards WHERE ref LIKE ?', [ref + '_%']);
        expect(Number(used.count)).toBe(6);
    });
});