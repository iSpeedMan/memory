'use strict';

// Параллельный полный сброс рейтинга (аудит 3, P3): два одновременных
// resetAllRatings не должны ничего повредить — обе транзакции выставляют
// одну и ту же базу, гонка завершается консистентным состоянием.

const db = require('../../db');
const { resetAllRatings, BASE_RATING } = require('../../services/ratingService');

function run(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, function (err) { err ? reject(err) : resolve(this); });
    });
}
const getP = (sql, params = []) => new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => err ? reject(err) : resolve(row || null));
});
const resetP = () => new Promise((resolve, reject) => resetAllRatings(err => err ? reject(err) : resolve()));

let u1, u2;

beforeAll(async () => {
    u1 = (await run("INSERT INTO users (username, password, rating, rating_games) VALUES ('par_reset_a', 'x', 1840, 7)")).lastID;
    u2 = (await run("INSERT INTO users (username, password, rating, rating_games) VALUES ('par_reset_b', 'x', 1220, 3)")).lastID;
});

describe('resetAllRatings: параллельный запуск', () => {
    test('два одновременных сброса завершаются без ошибок и дают базу всем', async () => {
        const results = await Promise.allSettled([resetP(), resetP()]);
        // Оба вызова успешны (пересечение по строкам users не страшно:
        // дедлоки внутри db.transaction ретраятся автоматически)
        expect(results.map(r => r.status)).toEqual(['fulfilled', 'fulfilled']);

        const a = await getP('SELECT rating, rating_games FROM users WHERE id = ?', [u1]);
        const b = await getP('SELECT rating, rating_games FROM users WHERE id = ?', [u2]);
        expect(a.rating).toBe(BASE_RATING);
        expect(b.rating).toBe(BASE_RATING);
        expect(Number(a.rating_games)).toBe(0);
        expect(Number(b.rating_games)).toBe(0);
    });

    test('повторный сброс после гонки идемпотентен', async () => {
        await resetP();
        const a = await getP('SELECT rating FROM users WHERE id = ?', [u1]);
        expect(a.rating).toBe(BASE_RATING);
    });
});
