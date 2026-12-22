'use strict';

// Регрессия на гонку покупок (этап 1.1 стабилизации): два одновременных
// buyItem одного предмета должны дать ОДИН предмет и ОДНО списание монет.
// Раньше списание шло до INSERT, и проигравшая гонка коммитила списание
// с дружелюбным already_owned — монеты терялись без предмета.

const db = require('../../db');
const shopService = require('../../services/shopService');

const USER_NAME = 'race_buyer';
const ITEM_KEY = 'race_test_item';
const PRICE = 100;
const START_COINS = 1000;

let userId = null;

function run(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, function(err) { err ? reject(err) : resolve(this); });
    });
}

function get(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.get(sql, params, (err, row) => err ? reject(err) : resolve(row));
    });
}

function all(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.all(sql, params, (err, rows) => err ? reject(err) : resolve(rows || []));
    });
}

function buyItemP(uid, itemKey) {
    return new Promise(resolve => {
        shopService.buyItem(uid, itemKey, (err, result) => resolve({ err, result }));
    });
}

async function inventoryCount() {
    const rows = await all(
        'SELECT id FROM user_inventory WHERE user_id = ? AND item_key = ?',
        [userId, ITEM_KEY]
    );
    return rows.length;
}

beforeAll(async () => {
    await db.waitForReady();
    // afterEnv уже очистил таблицы; чистим ключи теста повторно на всякий случай
    await run('DELETE FROM user_inventory WHERE item_key = ?', [ITEM_KEY]);
    await run('DELETE FROM users WHERE username = ?', [USER_NAME]);
    await run('DELETE FROM shop_items WHERE item_key = ?', [ITEM_KEY]);

    const ins = await run(
        'INSERT INTO users (username, password, coins) VALUES (?, ?, ?)',
        [USER_NAME, 'race-test-hash-not-a-login', START_COINS]
    );
    userId = ins.lastID;
    await run(
        'INSERT INTO shop_items (item_key, category, name, price_mc, rarity, preview_data, is_active) VALUES (?, ?, ?, ?, ?, ?, 1)',
        [ITEM_KEY, 'card_skin', 'Race Test Item', PRICE, 'common', '{}']
    );
});

afterAll(async () => {
    await run('DELETE FROM user_inventory WHERE item_key = ?', [ITEM_KEY]).catch(() => {});
    await run('DELETE FROM users WHERE username = ?', [USER_NAME]).catch(() => {});
    await run('DELETE FROM shop_items WHERE item_key = ?', [ITEM_KEY]).catch(() => {});
});

describe('concurrent purchases (shop race)', () => {
    test('two parallel buys of the same item: one grant, one deduction', async () => {
        const [first, second] = await Promise.all([
            buyItemP(userId, ITEM_KEY),
            buyItemP(userId, ITEM_KEY)
        ]);

        const results = [first.result, second.result];
        const okCount = results.filter(r => r && r.ok).length;
        const ownedCount = results.filter(r => r && !r.ok && r.error === 'already_owned').length;
        if (okCount !== 1 || ownedCount !== 1) {
            // Диагностика гонки: сырые ответы обеих покупок (включая ошибки)
            console.log('RACE_RESULTS', JSON.stringify({ first, second }));
        }
        expect(okCount).toBe(1);
        expect(ownedCount).toBe(1);

        // Ровно один предмет в инвентаре
        expect(await inventoryCount()).toBe(1);

        // Ровно одно списание
        const user = await get('SELECT coins FROM users WHERE id = ?', [userId]);
        expect(Number(user.coins)).toBe(START_COINS - PRICE);

        // Успешный ответ несёт свежий баланс
        const winner = results.find(r => r.ok);
        expect(winner.newBalance).toBe(START_COINS - PRICE);
    });

    test('insufficient coins after INSERT: rollback frees the slot', async () => {
        // Баланс меньше цены: INSERT (точка сериализации) проходит, списание
        // невозможно -> TxRejected -> полный откат. Слот предмета НЕ должен
        // остаться занятым за несостоявшуюся покупку.
        await run('UPDATE users SET coins = ? WHERE id = ?', [PRICE - 1, userId]);
        await run('DELETE FROM user_inventory WHERE user_id = ? AND item_key = ?', [userId, ITEM_KEY]);

        const { result } = await buyItemP(userId, ITEM_KEY);
        expect(result).toEqual(expect.objectContaining({ ok: false, error: 'not_enough_coins' }));

        expect(await inventoryCount()).toBe(0);
        const user = await get('SELECT coins FROM users WHERE id = ?', [userId]);
        expect(Number(user.coins)).toBe(PRICE - 1);
    });

    test('sequential second buy stays friendly already_owned', async () => {
        await run('UPDATE users SET coins = ? WHERE id = ?', [START_COINS, userId]);
        await run('DELETE FROM user_inventory WHERE user_id = ? AND item_key = ?', [userId, ITEM_KEY]);

        const first = await buyItemP(userId, ITEM_KEY);
        expect(first.result.ok).toBe(true);

        const second = await buyItemP(userId, ITEM_KEY);
        expect(second.result).toEqual(expect.objectContaining({ ok: false, error: 'already_owned' }));
        expect(await inventoryCount()).toBe(1);

        const user = await get('SELECT coins FROM users WHERE id = ?', [userId]);
        expect(Number(user.coins)).toBe(START_COINS - PRICE);
    });
});
