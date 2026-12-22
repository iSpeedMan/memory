'use strict';

// Transactional outbox (аудит 3, P2-4): событие match_completed публикуется
// в транзакции финиша, воркер доводит квесты и достижения после коммита.
// Проверяем на реальной тестовой БД:
//   1) полный путь addGameResult → processPending: квесты обоих игроков,
//      идемпотентные достижения, терминальные флаги;
//   2) повторный вызов воркера не дублирует квесты;
//   3) атомарность фазы квестов: сбой на одном игроке откатывает прогресс
//      ВСЕХ игроков события (частично накрученный прогресс невозможен),
//      необрабатываемая строка после MAX_ATTEMPTS уходит в dead-letter.

const db = require('../../db');
const outboxService = require('../../services/outboxService');
const { addGameResult } = require('../../services/gameHistory');

function run(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, function (err) { err ? reject(err) : resolve(this); });
    });
}
const getP = (sql, params = []) => new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => err ? reject(err) : resolve(row || null));
});

let userA, userB;

beforeAll(async () => {
    userA = (await run("INSERT INTO users (username, password) VALUES ('ob_player_a', 'x')")).lastID;
    userB = (await run("INSERT INTO users (username, password) VALUES ('ob_player_b', 'x')")).lastID;
});

afterEach(async () => {
    // Состояние между тестами: события, их эффекты и история матча
    await run('DELETE FROM event_outbox');
    await run('DELETE FROM user_quests');
    await run('DELETE FROM user_achievements');
    await run('DELETE FROM game_history');
});

describe('outbox: полный путь финиша', () => {
    test('addGameResult публикует событие, воркер доводит квесты и достижения', async () => {
        const finish = await new Promise((resolve, reject) => addGameResult({
            player1Id: userA, player2Id: userB,
            player1Name: 'A', player2Name: 'B',
            player1Score: 7, player2Score: 3,
            category: 'cats', isBotGame: false, failedFlips: 0, maxCombo: 4, gridSize: 8,
            outboxEvents: [
                {
                    userId: userA,
                    quest: { isWinner: true, maxCombo: 2 },
                    check: { isBotGame: false, isWinner: true, category: 'cats', maxCombo: 4, failedFlips: 0, gridSize: 8, myScore: 7, oppScore: 3, hintsUsed: 0 }
                },
                {
                    userId: userB,
                    quest: { isWinner: false, maxCombo: 1 },
                    check: { isBotGame: false, isWinner: false, category: 'cats', maxCombo: 4, failedFlips: 2, gridSize: 8, myScore: 3, oppScore: 7, hintsUsed: 2 }
                },
            ]
        }, (err, res) => err ? reject(err) : resolve(res)));

        // Событие опубликовано В транзакции финиша: матч и событие существуют вместе
        const pending = await getP('SELECT id, type FROM event_outbox WHERE processed_at IS NULL');
        expect(pending).not.toBeNull();
        expect(pending.type).toBe('match_completed');
        const payload = JSON.parse((await getP('SELECT payload FROM event_outbox WHERE id = ?', [pending.id])).payload);
        expect(payload.gameId).toBe(finish.gameId);
        expect(payload.events).toHaveLength(2);

        expect(await outboxService.processPending(null)).toBe(1);

        // Квесты: инкременты обеих сторон, max-квест через GREATEST
        const qaPlay = await getP('SELECT progress FROM user_quests WHERE user_id = ? AND quest_key = ?', [userA, 'play_games']);
        const qaWin = await getP('SELECT progress FROM user_quests WHERE user_id = ? AND quest_key = ?', [userA, 'win_games']);
        const qaCombo = await getP('SELECT progress FROM user_quests WHERE user_id = ? AND quest_key = ?', [userA, 'combo_master']);
        const qbPlay = await getP('SELECT progress FROM user_quests WHERE user_id = ? AND quest_key = ?', [userB, 'play_games']);
        const qbWin = await getP('SELECT progress FROM user_quests WHERE user_id = ? AND quest_key = ?', [userB, 'win_games']);
        const qbCombo = await getP('SELECT progress FROM user_quests WHERE user_id = ? AND quest_key = ?', [userB, 'combo_master']);
        expect(qaPlay.progress).toBe(1);
        expect(qaWin.progress).toBe(1);
        expect(qaCombo.progress).toBe(2); // max(2)
        expect(qbPlay.progress).toBe(1);
        expect(qbWin).toBeNull();         // проигравший — без win_games
        expect(qbCombo.progress).toBe(1);

        // Достижения: событийные (8×8, flawless, без подсказок) — у обеих сторон
        const achA = await getP("SELECT COUNT(*) AS c FROM user_achievements WHERE user_id = ? AND achievement_key IN ('big_board','flawless','no_hints_win')", [userA]);
        const achB = await getP("SELECT COUNT(*) AS c FROM user_achievements WHERE user_id = ? AND achievement_key = 'big_board'", [userB]);
        expect(achA.c).toBe(3);
        expect(achB.c).toBe(1);

        // Терминальное состояние строки
        const done = await getP('SELECT quests_done, ach_done, processed_at FROM event_outbox WHERE id = ?', [pending.id]);
        expect(done.quests_done).toBe(1);
        expect(done.ach_done).toBe(1);
        expect(done.processed_at).not.toBeNull();
    });

    test('повторный вызов воркера не дублирует квесты', async () => {
        await run(
            "INSERT INTO event_outbox (type, payload, created_at) VALUES ('match_completed', ?, ?)",
            [JSON.stringify({
                gameId: null,
                events: [{ userId: userA, quest: { isWinner: true, maxCombo: 0 }, check: { isBotGame: true, isWinner: true, botDifficulty: 'easy', gridSize: 6, maxCombo: 0, failedFlips: 1, hintsUsed: 1, category: 'cats', myScore: 5, oppScore: 1 } }]
            }), Date.now()]
        );

        expect(await outboxService.processPending(null)).toBe(1);
        expect(await outboxService.processPending(null)).toBe(0); // уже processed_at

        const play = await getP('SELECT progress FROM user_quests WHERE user_id = ? AND quest_key = ?', [userA, 'play_games']);
        const win = await getP('SELECT progress FROM user_quests WHERE user_id = ? AND quest_key = ?', [userA, 'win_games']);
        expect(play.progress).toBe(1);
        expect(win.progress).toBe(1);
    });
});

describe('outbox: атомарность фазы квестов и dead-letter', () => {
    test('строка с исчерпанными попытками после краша воркера уходит в dead-letter (recovery)', async () => {
        // Аудит 4, P2: краш на последней попытке — attempts = MAX_ATTEMPTS,
        // processed_at пуст, лок отсутствует. Обычная выборка (attempts < MAX)
        // такую строку уже не видит; recovery-проход обязан отправить её в
        // dead-letter, иначе она зависает навсегда
        await run(
            "INSERT INTO event_outbox (type, payload, created_at, attempts) VALUES ('match_completed', ?, ?, ?)",
            [JSON.stringify({ gameId: null, events: [{ userId: userA, quest: { isWinner: true, maxCombo: 0 }, check: { isBotGame: true, isWinner: true, botDifficulty: 'easy', gridSize: 6, maxCombo: 0, failedFlips: 0, hintsUsed: 0, category: 'cats', myScore: 1, oppScore: 0 } }] }), Date.now(), outboxService.MAX_ATTEMPTS]
        );

        expect(await outboxService.processPending(null)).toBe(1);
        const row = await getP('SELECT processed_at, last_error, attempts FROM event_outbox');
        expect(row.processed_at).not.toBeNull();
        expect(row.last_error).toBeTruthy();
        expect(Number(row.attempts)).toBe(outboxService.MAX_ATTEMPTS);
        // Recovery НЕ пытается обработать строку заново — квесты не применены
        const q = await getP('SELECT COUNT(*) AS c FROM user_quests WHERE user_id = ?', [userA]);
        expect(Number(q.c)).toBe(0);
    });

    test('сбой инкремента одного игрока откатывает прогресс всех и завершается dead-letter', async () => {
        const ghostId = 987654321; // пользователя нет — FK user_quests отвергнет вставку
        await run(
            "INSERT INTO event_outbox (type, payload, created_at) VALUES ('match_completed', ?, ?)",
            [JSON.stringify({
                gameId: null,
                events: [
                    { userId: userA, quest: { isWinner: false, maxCombo: 0 }, check: { isBotGame: true, isWinner: false, botDifficulty: 'easy', gridSize: 6, maxCombo: 0, failedFlips: 0, hintsUsed: 0, category: 'cats', myScore: 1, oppScore: 2 } },
                    { userId: ghostId, quest: { isWinner: false, maxCombo: 0 }, check: { isBotGame: true, isWinner: false, botDifficulty: 'easy', gridSize: 6, maxCombo: 0, failedFlips: 0, hintsUsed: 0, category: 'cats', myScore: 1, oppScore: 2 } },
                ]
            }), Date.now()]
        );

        // Попытка 1: транзакция квестов откатилась целиком — у валидного игрока
        // прогресс НЕ появился (частичное применение невозможно)
        expect(await outboxService.processPending(null)).toBe(0);
        const partial = await getP('SELECT COUNT(*) AS c FROM user_quests WHERE user_id = ?', [userA]);
        expect(partial.c).toBe(0);
        let row = await getP('SELECT attempts, processed_at FROM event_outbox');
        expect(row.processed_at).toBeNull();

        // Попытки 2..MAX_ATTEMPTS: на последней строка уходит в dead-letter
        for (let i = 0; i < outboxService.MAX_ATTEMPTS - 1; i++) {
            await outboxService.processPending(null);
        }
        row = await getP('SELECT attempts, processed_at, last_error FROM event_outbox');
        expect(row.attempts).toBe(outboxService.MAX_ATTEMPTS);
        expect(row.processed_at).not.toBeNull();
        expect(row.last_error).toBeTruthy();
        // Прогресс валидного игрока так и не появился — корректный финал
        const still = await getP('SELECT COUNT(*) AS c FROM user_quests WHERE user_id = ?', [userA]);
        expect(still.c).toBe(0);

        // Dead-lettered строка больше не выбирается воркером
        expect(await outboxService.processPending(null)).toBe(0);
    });
});
