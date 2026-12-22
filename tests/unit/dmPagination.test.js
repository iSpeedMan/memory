'use strict';

// Регрессия пагинации DM (этап 2.1): курсор beforeId обязан применяться ко
// ВСЕМ направлениям переписки. Раньше AND dm.id < ? склеивался только со
// второй веткой OR (приоритет операторов над OR) — сообщения первого
// направления игнорировали курсор и дублировались на каждой странице.

const db = require('../../db');
const dmService = require('../../services/dmService');

let u1 = null;
let u2 = null;

function run(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, function(err) { err ? reject(err) : resolve(this); });
    });
}

function saveP(sender, receiver, content) {
    return new Promise(resolve => {
        dmService.saveMessage(sender, receiver, content, res => resolve(res));
    });
}

function getHistoryP(limit, beforeId) {
    return new Promise((resolve, reject) => {
        dmService.getHistory(u1, u2, limit, (err, list, hasMore) => {
            if (err) reject(err); else resolve({ list, hasMore });
        }, beforeId);
    });
}

beforeAll(async () => {
    await db.waitForReady();
    // afterEnv уже очистил таблицы; удаление пользователей каскадно чистит их DM
    const a = await run("INSERT INTO users (username, password) VALUES ('dm_page_a', 'x')");
    const b = await run("INSERT INTO users (username, password) VALUES ('dm_page_b', 'x')");
    u1 = a.lastID;
    u2 = b.lastID;
    // 8 сообщений с чередованием направлений — именно смешанная переписка
    // ловит баг «курсор работает только для одной ветки OR»
    for (let i = 1; i <= 8; i++) {
        const [s, r] = (i % 2 === 1) ? [u1, u2] : [u2, u1];
        await saveP(s, r, `msg-${i}`);
    }
});

afterAll(async () => {
    await run('DELETE FROM users WHERE id IN (?, ?)', [u1, u2]).catch(() => {});
});

describe('dm getHistory pagination', () => {
    test('first page returns newest messages with hasMore', async () => {
        const { list, hasMore } = await getHistoryP(3);
        expect(hasMore).toBe(true);
        // Страница отдаётся по возрастанию id (от старых к новым внутри страницы)
        expect(list.map(m => m.content)).toEqual(['msg-6', 'msg-7', 'msg-8']);
    });

    test('walking pages by cursor yields every message exactly once', async () => {
        const seen = new Set();
        let cursor;
        let hasMore = true;
        let pages = 0;
        while (hasMore && pages < 10) {
            const { list, hasMore: more } = await getHistoryP(3, cursor);
            for (const m of list) {
                // Ключевая проверка: сообщение не должно вернуться на второй странице
                expect(seen.has(m.id)).toBe(false);
                seen.add(m.id);
            }
            hasMore = more;
            if (more) cursor = list[0].id; // самый старый id текущей страницы
            pages++;
        }
        expect(pages).toBeGreaterThanOrEqual(3);
        expect(seen.size).toBe(8);
    });

    test('both conversation directions appear across pages', async () => {
        // Баг проявлялся как «затопление» одним направлением: проверяем,
        // что страницы содержат оба направления (u1→u2 и u2→u1)
        const { list } = await getHistoryP(8);
        const senders = new Set(list.map(m => m.senderId));
        expect(senders.has(u1)).toBe(true);
        expect(senders.has(u2)).toBe(true);
    });
});
