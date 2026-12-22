'use strict';

// Транзакции db.transaction на MySQL: коммит всего батча, полный откат при
// ошибке и независимость параллельных транзакций (каждая на своём соединении
// пула). Раньше этот файл проверял очередь транзакций SQLite — поддержка
// SQLite удалена, проект работает только на MySQL.

const db = require('../../db');

function run(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, function(err) {
            if (err) reject(err); else resolve(this);
        });
    });
}

const get = (sql, params = []) => new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row)));
});

describe('MySQL transactions', () => {
    beforeAll(async () => {
        await db.waitForReady();
        await run(`CREATE TABLE IF NOT EXISTS transaction_test (
            id INT AUTO_INCREMENT PRIMARY KEY,
            marker VARCHAR(64) UNIQUE NOT NULL
        )`);
        await run('DELETE FROM transaction_test');
    });

    afterAll(async () => {
        await run('DROP TABLE IF EXISTS transaction_test');
    });

    test('commits the whole batch', async () => {
        await db.transaction(async tx => {
            await tx.run('INSERT INTO transaction_test (marker) VALUES (?)', ['commit-1']);
            await tx.run('INSERT INTO transaction_test (marker) VALUES (?)', ['commit-2']);
        });
        const row = await get('SELECT COUNT(*) AS count FROM transaction_test');
        expect(row.count).toBe(2);
    });

    test('rolls back everything on error', async () => {
        await expect(db.transaction(async tx => {
            await tx.run('INSERT INTO transaction_test (marker) VALUES (?)', ['rollback-1']);
            throw new Error('boom');
        })).rejects.toThrow('boom');
        const row = await get(
            'SELECT COUNT(*) AS count FROM transaction_test WHERE marker = ?',
            ['rollback-1']
        );
        expect(row.count).toBe(0);
    });

    test('TxRejected: rolls back and resolves with payload', async () => {
        // Бизнес-отказ после частичной записи: вставка должна откатиться,
        // а промис — РЕШИТЬСЯ payload'ом (это не ошибка для вызывающего кода).
        const payload = { ok: false, error: 'not_enough_coins' };
        const result = await db.transaction(async tx => {
            await tx.run('INSERT INTO transaction_test (marker) VALUES (?)', ['reject-1']);
            throw new db.TxRejected(payload);
        });
        expect(result).toEqual(payload);
        const row = await get(
            'SELECT COUNT(*) AS count FROM transaction_test WHERE marker = ?',
            ['reject-1']
        );
        expect(row.count).toBe(0);
    });

    test('TxRejected: payload survives nested returns and is exported', async () => {
        expect(typeof db.TxRejected).toBe('function');
        const err = new db.TxRejected({ ok: false, error: 'x' });
        expect(err instanceof Error).toBe(true);
        expect(err.payload).toEqual({ ok: false, error: 'x' });
    });

    test('runs concurrent transactions without losing writes', async () => {
        const transactions = Array.from({ length: 8 }, (_, index) => db.transaction(async tx => {
            await tx.run('INSERT INTO transaction_test (marker) VALUES (?)', [`parallel-${index}`]);
            const row = await tx.get('SELECT COUNT(*) AS count FROM transaction_test', []);
            return Number(row.count);
        }));
        const counts = await Promise.all(transactions);
        // Каждая транзакция видна хотя бы со своей вставкой.
        counts.forEach(count => expect(count).toBeGreaterThan(0));
        const final = await get('SELECT COUNT(*) AS count FROM transaction_test');
        expect(Number(final.count)).toBe(10);
    });

    test('ER_LOCK_DEADLOCK повторяется на новом соединении и доходит до результата', async () => {
        // Первая попытка бросает штатную ошибку дедлока InnoDB (errno 1213),
        // транзакция откатывается, db.transaction повторяет work с чистого
        // листа — вторая попытка доходит до коммита.
        let calls = 0;
        const result = await db.transaction(async tx => {
            calls++;
            if (calls === 1) {
                await tx.run('INSERT INTO transaction_test (marker) VALUES (?)', ['dl-attempt']);
                const err = new Error('Deadlock found when trying to get lock; try restarting transaction');
                err.code = 'ER_LOCK_DEADLOCK';
                err.errno = 1213;
                throw err;
            }
            return 'done';
        });
        expect(result).toBe('done');
        expect(calls).toBe(2);
        // Откаченная вставка первой попытки не появилась после ретрая
        const row = await get('SELECT COUNT(*) AS count FROM transaction_test WHERE marker = ?', ['dl-attempt']);
        expect(row.count).toBe(0);
    });

    test('обычная ошибка не ретраится', async () => {
        let calls = 0;
        await expect(db.transaction(async () => {
            calls++;
            throw new Error('boom');
        })).rejects.toThrow('boom');
        expect(calls).toBe(1);
    });

    test('TxRejected не ретраится (бизнес-отказ решается payload-ом)', async () => {
        let calls = 0;
        const result = await db.transaction(async () => {
            calls++;
            throw new db.TxRejected({ ok: false, reason: 'not_enough' });
        });
        expect(result).toEqual({ ok: false, reason: 'not_enough' });
        expect(calls).toBe(1);
    });
});
