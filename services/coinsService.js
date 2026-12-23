const db = require('../db');
const logger = require('../utils/logger');
const { localDateString } = require('../utils/helpers');

const GIFT_MAX = 1000; // максимум монет в одном подарке

function getCoins(userId, cb) {
    db.get('SELECT coins FROM users WHERE id = ?', [userId], (err, row) => {
        cb(err, row ? (row.coins || 0) : 0);
    });
}

// Начисление внутри ЧУЖОЙ транзакции (используется addGameResult, этап 2.3).
// При переданном ref начисление фиксируется в журнале coin_awards:
// UNIQUE(user_id, ref) + INSERT IGNORE дают «не более одного раза» — повтор
// того же события (retry, повторная проводка) баланс не меняет. Неизвестный
// пользователь тоже даёт awarded=false.
// Возвращает { awarded, balance }: awarded=false — начисления не было.
//
// Порядок операций важен для блокировок: СНАЧАЛА X-замок строки пользователя
// (SELECT ... FOR UPDATE), потом INSERT в журнал. Проверка внешнего ключа у
// INSERT берёт S-замок на родительскую строку users; если бы UPDATE делался
// после INSERT (как раньше), две параллельные транзакции держали бы S и обе
// ждали апгрейда до X — гарантированный дедлок (ловится стресс-пробой
// параллельных финишей). FOR UPDATE первым запросом исключает апгрейд:
// конкурентные начисления просто выстраиваются в очередь.
async function awardInTx(tx, userId, amount, reason, ref) {
    if (!userId || userId === 'bot_cpu' || !Number.isFinite(amount) || amount <= 0) {
        return { awarded: false, balance: 0 };
    }
    const locked = await tx.get('SELECT coins FROM users WHERE id = ? FOR UPDATE', [userId]);
    if (!locked) {
        // Пользователь не существует — раньше INSERT IGNORE глотал FK-ошибку,
        // результат тот же (awarded=false), но без лишнего INSERT
        return { awarded: false, balance: 0 };
    }
    if (ref) {
        const ins = await tx.run(
            'INSERT IGNORE INTO coin_awards (user_id, ref, amount, reason, created_at) VALUES (?, ?, ?, ?, ?)',
            [userId, String(ref).slice(0, 64), amount, String(reason || 'game').slice(0, 32), Date.now()]
        );
        if (!ins.changes) {
            // Реф уже использован — не начисляем; баланс не менялся,
            // возвращаем прочитанное значение
            return { awarded: false, balance: locked.coins || 0 };
        }
    }
    await tx.run('UPDATE users SET coins = COALESCE(coins, 0) + ? WHERE id = ?', [amount, userId]);
    const row = await tx.get('SELECT coins FROM users WHERE id = ?', [userId]);
    return { awarded: true, balance: row ? (row.coins || 0) : 0 };
}

// Начисление атомарно: UPDATE и чтение нового баланса выполняются в одной
// транзакции, поэтому параллельные начисления не теряются и в событии
// coinsUpdate уходит актуальный баланс. Необязательный ref включает
// идемпотентность через журнал coin_awards (см. awardInTx).
function awardCoins(userId, amount, io, reason, ref) {
    if (!userId || userId === 'bot_cpu' || !Number.isFinite(amount) || amount <= 0) return;
    return db.transaction(async (tx) => awardInTx(tx, userId, amount, reason, ref)).then(({ awarded, balance }) => {
        if (!awarded) {
            logger.info({ userId, amount, reason, ref }, 'coin award skipped — ref already used');
            return;
        }
        if (io) io.to('user_' + userId).emit('coinsUpdate', { coins: balance, delta: amount, reason: reason || 'game' });
    }).catch(err => {
        logger.warn({ err, userId, amount, reason }, 'awardCoins failed');
    });
}

// Списание атомарно: условие WHERE гарантирует, что баланс не уйдёт в минус
// при параллельных списаниях; новый баланс читается внутри транзакции.
// Сумма — целое число монет: дробные списания дают дробные балансы и
// зависят от режимов округления MariaDB.
function spendCoins(userId, amount, cb) {
    if (!userId || userId === 'bot_cpu' || !Number.isInteger(amount) || amount <= 0) {
        return cb(null, { ok: false, reason: 'invalid' });
    }
    db.transaction(async (tx) => {
        const update = await tx.run(
            'UPDATE users SET coins = coins - ? WHERE id = ? AND COALESCE(coins, 0) >= ?',
            [amount, userId, amount]
        );
        if (update.changes !== 1) return { ok: false, reason: 'not_enough' };
        const row = await tx.get('SELECT coins FROM users WHERE id = ?', [userId]);
        return { ok: true, newBalance: row ? (row.coins || 0) : 0 };
    }).then(result => cb(null, result))
      .catch(err => cb(err, { ok: false, reason: 'db_error' }));
}

// Подарок монет другу: атомарный перевод. Списание с условием «хватает
// баланса» внутри транзакции — параллельные траты/подарки не уведут баланс
// в минус, а получателю монеты начисляются той же транзакцией.
function giftCoins(senderId, receiverId, amount, cb) {
    if (!senderId || !receiverId || senderId === receiverId ||
        !Number.isInteger(amount) || amount < 1 || amount > GIFT_MAX) {
        return cb(null, { ok: false, reason: 'invalid' });
    }
    db.transaction(async (tx) => {
        const take = await tx.run(
            'UPDATE users SET coins = COALESCE(coins, 0) - ? WHERE id = ? AND COALESCE(coins, 0) >= ?',
            [amount, senderId, amount]
        );
        if (take.changes !== 1) return { ok: false, reason: 'not_enough' };
        const give = await tx.run('UPDATE users SET coins = COALESCE(coins, 0) + ? WHERE id = ?', [amount, receiverId]);
        if (give.changes !== 1) {
            // Получатель исчез между проверкой в маршруте и переводом: без этой
            // проверки монеты отправителя списались бы «в никуда» (FK users на
            // саму себя нет). Бизнес-откат возвращает всё как было.
            throw new db.TxRejected({ ok: false, reason: 'unknown_receiver' });
        }
        const sRow = await tx.get('SELECT coins FROM users WHERE id = ?', [senderId]);
        const rRow = await tx.get('SELECT coins FROM users WHERE id = ?', [receiverId]);
        return {
            ok: true,
            senderCoins: sRow ? (sRow.coins || 0) : 0,
            receiverCoins: rRow ? (rRow.coins || 0) : 0
        };
    }).then(result => cb(null, result))
      .catch(err => cb(err, { ok: false, reason: 'db_error' }));
}

function checkAndAwardDailyBonus(userId, io, cb) {
    if (!userId || userId === 'bot_cpu') return cb && cb(false);
    // Дата в часовом поясе приложения (APP_TIMEZONE), а не в UTC —
    // «новый день» наступает в местную полночь.
    const today = localDateString();
    const yesterday = localDateString(new Date(Date.now() - 86400000));
    // Аудит Memcoin-sweep (P2): единая формула с routes/dailyReward.js —
    // base × clamp(streak, 1, 50). Раньше WS-автоклейм (при входе в комнату)
    // выдавал фиксированные 20 MC, а HTTP-клейм — base × streak (до 250):
    // автоклейм «съедал» день за 20 монет, и честный streak-клейм возвращал
    // already_claimed — игрок систематически недополучал экономику, а сумма
    // зависела от порядка вызовов.
    const hintSettings = require('./hintSettings');
    const base = hintSettings.get().daily_base_reward || 5;
    db.transaction(async (tx) => {
        const row = await tx.get('SELECT last_daily_bonus, daily_streak FROM users WHERE id = ?', [userId]);
        if (!row || row.last_daily_bonus === today) return { claimed: false };
        const streak = row.last_daily_bonus === yesterday ? (row.daily_streak || 0) + 1 : 1;
        const coins = base * Math.min(Math.max(streak, 1), 50);
        const update = await tx.run(
            'UPDATE users SET last_daily_bonus = ?, daily_streak = ?, coins = COALESCE(coins, 0) + ? WHERE id = ? AND (last_daily_bonus IS NULL OR last_daily_bonus <> ?)',
            [today, streak, coins, userId, today]
        );
        if (update.changes !== 1) return { claimed: false };
        const balance = await tx.get('SELECT coins FROM users WHERE id = ?', [userId]);
        return { claimed: true, coins, balance: balance?.coins || 0, streak };
    }).then(result => {
        if (!result.claimed) return cb && cb(false);
        if (io) io.to('user_' + userId).emit('coinsUpdate', { coins: result.balance, delta: result.coins, reason: 'daily_bonus' });
        const { awardDailyAchievements } = require('./achievementService');
        awardDailyAchievements(userId, result.streak, io)
            .then(() => cb && cb(true))
            .catch(() => cb && cb(true));
    }).catch(() => cb && cb(false));
}

module.exports = { getCoins, awardCoins, awardInTx, spendCoins, giftCoins, checkAndAwardDailyBonus };
