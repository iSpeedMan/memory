'use strict';

// Регрессионные тесты версионированных миграций и внешних ключей.
// Глобальная настройка (globalSetup) применяет миграции к тестовой базе —
// здесь проверяем их результат: журнал, FK-ограничения, каскадное удаление.

const db = require('../../db');
const migrator = require('../../db/migrator');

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

function all(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.all(sql, params, (err, rows) => err ? reject(err) : resolve(rows || []));
    });
}

let seq = 0;
function createUser(username) {
    return new Promise((resolve, reject) => {
        db.run(
            'INSERT INTO users (username, password, coins) VALUES (?, ?, 100)',
            [`${username}_${++seq}`, 'test'],
            function (err) { err ? reject(err) : resolve(this.lastID); }
        );
    });
}

describe('миграции схемы', () => {
    test('журнал миграций заполнен при старте сервера', async () => {
        const rows = await all('SELECT name FROM schema_migrations ORDER BY name');
        const names = rows.map(r => r.name);
        expect(names).toEqual(expect.arrayContaining([
            '001_baseline.sql',
            '002_cleanup_orphan_rows.sql',
            '003_add_foreign_keys.sql',
            '004_coin_awards.sql'
        ]));
    });

    test('повторный прогон миграций ничего не применяет заново', async () => {
        const before = await get('SELECT COUNT(*) AS c FROM schema_migrations');
        await migrator.runMigrations(db); // не должен ни упасть, ни задвоить записи
        const after = await get('SELECT COUNT(*) AS c FROM schema_migrations');
        expect(Number(after.c)).toBe(Number(before.c));
    });

    test('FK: строка лидерборда с несуществующим user_id отклоняется', async () => {
        await expect(run(
            "INSERT INTO leaderboard (user_id, username, category, score) VALUES (999999, 'ghost', 'stars', 1)"
        )).rejects.toThrow();
    });

    test('FK: удаление пользователя каскадно чистит его данные', async () => {
        const uid = await createUser('fk_cascade');
        const friend = await createUser('fk_cascade_friend');
        await run('INSERT INTO leaderboard (user_id, username, category, score) VALUES (?, ?, ?, ?)',
            [uid, 'fk_cascade', 'stars', 5]);
        await run('INSERT INTO user_inventory (user_id, item_key) VALUES (?, ?)', [uid, 'card_gold']);
        await run('INSERT INTO user_quests (user_id, quest_date, quest_key, progress) VALUES (?, ?, ?, ?)',
            [uid, '2099-01-01', 'win_matches', 1]);
        await run('INSERT INTO friends (requester_id, addressee_id, status) VALUES (?, ?, ?)',
            [uid, friend, 'accepted']);
        await run('INSERT INTO direct_messages (sender_id, receiver_id, content) VALUES (?, ?, ?)',
            [uid, friend, 'hello']);

        await run('DELETE FROM users WHERE id = ?', [uid]);

        expect(await get('SELECT COUNT(*) AS c FROM leaderboard WHERE user_id = ?', [uid])).toEqual({ c: 0 });
        expect(await get('SELECT COUNT(*) AS c FROM user_inventory WHERE user_id = ?', [uid])).toEqual({ c: 0 });
        expect(await get('SELECT COUNT(*) AS c FROM user_quests WHERE user_id = ?', [uid])).toEqual({ c: 0 });
        expect(await get('SELECT COUNT(*) AS c FROM friends WHERE requester_id = ? OR addressee_id = ?', [uid, uid])).toEqual({ c: 0 });
        expect(await get('SELECT COUNT(*) AS c FROM direct_messages WHERE sender_id = ? OR receiver_id = ?', [uid, uid])).toEqual({ c: 0 });
        // Соперник жив — каскад шёл только от удалённого пользователя
        expect(await get('SELECT COUNT(*) AS c FROM users WHERE id = ?', [friend])).toEqual({ c: 1 });
    });

    test('coin_awards: UNIQUE(user_id, ref) отклоняет повторный реф', async () => {
        const uid = await createUser('fk_uq_coins');
        const ref = `uq_${++seq}_${Date.now()}`;
        await run('INSERT INTO coin_awards (user_id, ref, amount, created_at) VALUES (?, ?, 10, ?)', [uid, ref, Date.now()]);
        await expect(run(
            'INSERT INTO coin_awards (user_id, ref, amount, created_at) VALUES (?, ?, 10, ?)', [uid, ref, Date.now()]
        )).rejects.toThrow();
    });

    test('coin_awards: удаление пользователя каскадно чистит журнал', async () => {
        const uid = await createUser('fk_coins_awards');
        await run('INSERT INTO coin_awards (user_id, ref, amount, reason, created_at) VALUES (?, ?, 30, ?, ?)',
            [uid, `cascade_${++seq}`, 'win', Date.now()]);
        await run('DELETE FROM users WHERE id = ?', [uid]);
        expect(await get('SELECT COUNT(*) AS c FROM coin_awards WHERE user_id = ?', [uid])).toEqual({ c: 0 });
    });
});
