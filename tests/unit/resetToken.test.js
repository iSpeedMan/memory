'use strict';

// Атомарное потребление reset-токена (пакет 5, аудит P2): условие
// reset_token/reset_expires живёт в самом UPDATE маршрута /api/reset-password,
// поэтому два параллельных запроса с одним токеном не могут оба сменить пароль
// — второй получает changes = 0. Здесь проверяется SQL-семантика ровно того
// UPDATE, который исполняет маршрут (текст запроса продублирован намеренно:
// расхождение с маршрутом должно быть заметно при правке любого из мест).

const crypto = require('crypto');
const db = require('../../db');

const run = (sql, params = []) => new Promise((resolve, reject) => {
    db.run(sql, params, function (err) {
        if (err) reject(err); else resolve(this); // this: { lastID, changes }
    });
});

const get = (sql, params = []) => new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => err ? reject(err) : resolve(row));
});

const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
const suffix = Date.now();

// Точная копия условного UPDATE из routes/auth.js (reset-password)
const CONSUME_SQL =
    'UPDATE users SET password = ?, reset_token = NULL, reset_expires = NULL, ' +
    'sess_ver = COALESCE(sess_ver, 0) + 1 WHERE id = ? AND reset_token = ? AND reset_expires > ?';

let validId;    // токен валиден: успешное потребление
let reusedId;   // тот же токен дважды подряд
let expiredId;  // срок истёк
let wrongId;    // хеш не совпадает

beforeAll(async () => {
    const expires = Date.now() + 3600000;
    const ins = 'INSERT INTO users (username, password, reset_token, reset_expires, sess_ver) VALUES (?, ?, ?, ?, 3)';
    validId = (await run(ins, [`rst_valid_${suffix}`, 'oldhash', sha256('tok_valid'), expires])).lastID;
    reusedId = (await run(ins, [`rst_reused_${suffix}`, 'oldhash', sha256('tok_reused'), expires])).lastID;
    expiredId = (await run(ins, [`rst_expired_${suffix}`, 'oldhash', sha256('tok_expired'), Date.now() - 1000])).lastID;
    wrongId = (await run(ins, [`rst_wrong_${suffix}`, 'oldhash', sha256('tok_right'), expires])).lastID;
});

afterAll(async () => {
    const ids = [validId, reusedId, expiredId, wrongId].filter(Boolean);
    if (ids.length) await run('DELETE FROM users WHERE id IN (?)', [ids]).catch(() => {});
});

describe('reset token is consumed atomically', () => {
    test('valid token: пароль меняется, токен обнуляется, sess_ver 3 -> 4', async () => {
        const res = await run(CONSUME_SQL, ['newhash', validId, sha256('tok_valid'), Date.now()]);
        expect(Number(res.changes)).toBe(1);
        const row = await get('SELECT password, reset_token, reset_expires, sess_ver FROM users WHERE id = ?', [validId]);
        expect(row.password).toBe('newhash');
        expect(row.reset_token).toBeNull();
        expect(row.reset_expires).toBeNull();
        expect(Number(row.sess_ver)).toBe(4);
    });

    test('повторное использование того же токена: changes = 0, пароль не перезатёрт', async () => {
        const res = await run(CONSUME_SQL, ['attackerhash', reusedId, sha256('tok_reused'), Date.now()]);
        expect(Number(res.changes)).toBe(1); // первый параллельный запрос успел
        const second = await run(CONSUME_SQL, ['attackerhash', reusedId, sha256('tok_reused'), Date.now()]);
        expect(Number(second.changes)).toBe(0); // второй — уже нет
        const row = await get('SELECT password, sess_ver FROM users WHERE id = ?', [reusedId]);
        expect(row.password).toBe('attackerhash'); // пароль первого запроса цел
        expect(Number(row.sess_ver)).toBe(4);      // и инкремент ровно один
    });

    test('истёкший токен: changes = 0, пароль и sess_ver не тронуты', async () => {
        const res = await run(CONSUME_SQL, ['newhash', expiredId, sha256('tok_expired'), Date.now()]);
        expect(Number(res.changes)).toBe(0);
        const row = await get('SELECT password, sess_ver, reset_token FROM users WHERE id = ?', [expiredId]);
        expect(row.password).toBe('oldhash');
        expect(Number(row.sess_ver)).toBe(3);
        expect(row.reset_token).toBe(sha256('tok_expired'));
    });

    test('чужой токен (хеш не совпал): changes = 0', async () => {
        const res = await run(CONSUME_SQL, ['newhash', wrongId, sha256('tok_wrong'), Date.now()]);
        expect(Number(res.changes)).toBe(0);
        const row = await get('SELECT password FROM users WHERE id = ?', [wrongId]);
        expect(row.password).toBe('oldhash');
    });
});
