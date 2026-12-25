const conf = require('./conf');
// Проект работает только на MySQL/MariaDB — поддержка SQLite полностью удалена.
let dbWrapper = {
    type: 'mysql',
    isReady: false,
    run: () => {},
    get: () => {},
    all: () => {},
    close: (callback) => { if (callback) callback(); },
    end: () => Promise.resolve()
};

function callbackToPromise(method, context, sql, params) {
    return new Promise((resolve, reject) => {
        method.call(context, sql, params, function(err, result) {
            if (err) return reject(err);
            resolve({ result, context: this });
        });
    });
}

// Бизнес-отказ внутри db.transaction: work бросает TxRejected(payload) —
// транзакция гарантированно откатывается, а промис РЕШАЕТСЯ этим payload.
// Обычный return после частичных записей транзакцию НЕ откатывает (COMMIT
// выполняется при любом обычном возврате из work), поэтому ветки
// «не хватило монет» и подобные, идущие ПОСЛЕ записи, обязаны использовать
// TxRejected — иначе частичные записи зафиксируются.
class TxRejected extends Error {
    constructor(payload) {
        super('transaction rejected — rolled back');
        this.name = 'TxRejected';
        this.payload = payload;
    }
}

{
    const mysql = require('mysql2');
    const pool = mysql.createPool({ ...conf.mysql, waitForConnections: true,
        // Лимит соединений можно переопределить окружением (тесты ставят 2,
        // чтобы 18 последовательных наборов jest не исчерпали max_connections).
        connectionLimit: Number(process.env.MYSQL_CONNECTION_LIMIT) || 10, queueLimit: 0,
        // DECIMAL/SUM() как числа (как было в SQLite): mysql2 по умолчанию
        // отдаёт DECIMAL строкой, а код сравнивает очки и монеты как числа.
        decimalNumbers: true,
        // Даты как строки ('YYYY-MM-DD', 'YYYY-MM-DD HH:MM:SS') — строковый формат
        // дат используется в сравнениях по всему коду.
        dateStrings: true });

    dbWrapper.run = function(sql, params, callback) {
        if (typeof params === 'function') { callback = params; params = []; }
        pool.query(sql, params, function(err, results) {
            if (callback) callback.call({ lastID: results?.insertId, changes: results?.affectedRows }, err);
        });
    };
    dbWrapper.get = function(sql, params, callback) {
        if (typeof params === 'function') { callback = params; params = []; }
        pool.query(sql, params, function(err, results) {
            callback(err, results && results.length > 0 ? results[0] : null);
        });
    };
    dbWrapper.all = function(sql, params, callback) {
        if (typeof params === 'function') { callback = params; params = []; }
        pool.query(sql, params, function(err, results) { callback(err, results); });
    };
    dbWrapper.close = function(callback) { pool.end(err => { if (callback) callback(err); }); };
    // Бэкапы MySQL делает mysqldump (см. /usr/local/bin/memory-backup.sh)
    // Диагностика пула под POOL_DEBUG=1: состав соединений и их флаги перед
    // закрытием (разбирались редкие сбои pool.end в тестах).
    dbWrapper.end = function() {
        return new Promise((resolve, reject) => {
            if (process.env.POOL_DEBUG) {
                try {
                    const conns = [];
                    for (let i = 0; i < pool._allConnections.length; i++) {
                        const c = pool._allConnections.get(i);
                        conns.push({
                            closed: !!c._closed,
                            closing: !!c._closing,
                            streamClosed: !!(c.stream && c.stream.destroyed),
                            endedCmd: c.addCommand === c._addCommandClosedState
                        });
                    }
                    console.log('POOL_DEBUG end: all=', pool._allConnections.length,
                        'free=', pool._freeConnections.length, JSON.stringify(conns));
                } catch (e) {
                    console.log('POOL_DEBUG introspect fail:', e.message);
                }
            }
            pool.end(err => err ? reject(err) : resolve());
        });
    };

    dbWrapper.transaction = function(work) {
        // Дедлок InnoDB (errno 1213) — штатно повторяемая ошибка: СУБД откатила
        // транзакцию целиком, повтор с чистого листа корректен, т.к. work
        // заново читает состояние внутри транзакции. Ретраится только сбой,
        // TxRejected (бизнес-отказ) разрешается без повторов. Соперник по
        // дедлоку к моменту повтора обычно уже завершился, поэтому короткий
        // разброс паузы почти всегда приводит к успеху с первой попытки.
        const DEADLOCK_ATTEMPTS = 3;
        const isDeadlock = err => err && (err.code === 'ER_LOCK_DEADLOCK' || err.errno === 1213);

        const runOnce = () => new Promise((resolve, reject) => {
            pool.getConnection((connectionErr, connection) => {
                if (connectionErr) return reject(connectionErr);
                connection.beginTransaction(async beginErr => {
                    if (beginErr) { connection.release(); return reject(beginErr); }
                    const tx = {
                        run: (sql, params = []) => new Promise((resolveRun, rejectRun) => {
                            connection.query(sql, params, (err, result) => err ? rejectRun(err) : resolveRun({
                                ...result, changes: result?.affectedRows, lastID: result?.insertId
                            }));
                        }),
                        get: (sql, params = []) => new Promise((resolveGet, rejectGet) => {
                            connection.query(sql, params, (err, rows) => err ? rejectGet(err) : resolveGet(rows?.[0] || null));
                        }),
                        all: (sql, params = []) => new Promise((resolveAll, rejectAll) => {
                            connection.query(sql, params, (err, rows) => err ? rejectAll(err) : resolveAll(rows || []));
                        })
                    };
                    try {
                        const result = await work(tx);
                        connection.commit(err => {
                            connection.release();
                            err ? reject(err) : resolve(result);
                        });
                    } catch (err) {
                        const business = err instanceof TxRejected;
                        connection.rollback(() => {
                            connection.release();
                            // Бизнес-отказ — не ошибка для вызывающего кода:
                            // сервис передаёт через него дружелюбный результат
                            // ({ ok: false, ... }), но записи уже откачены.
                            if (business) resolve(err.payload); else reject(err);
                        });
                    }
                });
            });
        });

        const attempt = n => runOnce().catch(err => {
            if (!isDeadlock(err) || n >= DEADLOCK_ATTEMPTS) throw err;
            const backoffMs = 10 + Math.floor(Math.random() * 40); // 10–50 мс
            return new Promise(resolve => setTimeout(resolve, backoffMs)).then(() => attempt(n + 1));
        });
        return attempt(1);
    };

    // Класс бизнес-отказа доступен сервисам: new db.TxRejected({ ok: false, ... })
    dbWrapper.TxRejected = TxRejected;

    dbWrapper.run(`CREATE TABLE IF NOT EXISTS users (
        id INT AUTO_INCREMENT PRIMARY KEY, username VARCHAR(255) UNIQUE NOT NULL,
        password VARCHAR(255) NOT NULL, email VARCHAR(255), is_admin TINYINT DEFAULT 0,
        avatar VARCHAR(10) DEFAULT '😶', theme VARCHAR(20) DEFAULT 'dark',
        language VARCHAR(20) DEFAULT 'auto', reset_token VARCHAR(255), reset_expires BIGINT,
        chat_muted_until BIGINT DEFAULT 0, chat_violations INT DEFAULT 0,
        chat_disabled TINYINT DEFAULT 0, coins INT DEFAULT 0,
        last_daily_bonus DATE NULL, daily_streak INT DEFAULT 0, gender VARCHAR(20) NULL,
        active_card_skin VARCHAR(64) DEFAULT 'card_default',
        active_board_bg VARCHAR(64) DEFAULT 'bg_default',
        active_match_color VARCHAR(64) DEFAULT 'color_blue',
        active_avatar_frame VARCHAR(64) DEFAULT 'frame_none',
        active_title VARCHAR(64) DEFAULT 'title_none',
        active_name_color VARCHAR(64) DEFAULT 'name_default',
        active_mine_skin VARCHAR(64) DEFAULT 'mine_default'
    )`);

    dbWrapper.run(`CREATE TABLE IF NOT EXISTS leaderboard (
        id INT AUTO_INCREMENT PRIMARY KEY, user_id INT NULL,
        username VARCHAR(255) NOT NULL,
        category VARCHAR(255) NOT NULL, score INT NOT NULL, date DATETIME DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_leaderboard_cat_score (category, score DESC),
        INDEX idx_leaderboard_score (score DESC),
        INDEX idx_leaderboard_username (username),
        INDEX idx_leaderboard_category (category),
        INDEX idx_leaderboard_user (user_id)
    )`);

    dbWrapper.run(`CREATE TABLE IF NOT EXISTS user_card_stats (
        user_id INT, category VARCHAR(255), card_value INT, matches INT DEFAULT 1,
        UNIQUE KEY unique_stat (user_id, category, card_value)
    )`);

    dbWrapper.run(`CREATE TABLE IF NOT EXISTS game_history (
        id INT AUTO_INCREMENT PRIMARY KEY,
        player1_id INT, player2_id INT,
        player1_name VARCHAR(255) NOT NULL, player2_name VARCHAR(255) NOT NULL,
        player1_score INT DEFAULT 0, player2_score INT DEFAULT 0,
        winner_id INT, category VARCHAR(255),
        is_bot_game TINYINT DEFAULT 0, bot_difficulty VARCHAR(20),
        failed_flips INT DEFAULT 0, max_combo INT DEFAULT 0, grid_size INT DEFAULT 6,
        played_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        finish_key VARCHAR(64) NULL,
        game_type VARCHAR(32) NULL,
        UNIQUE KEY idx_game_history_finish (finish_key),
        INDEX idx_p1 (player1_id), INDEX idx_p2 (player2_id), INDEX idx_date (played_at DESC),
        INDEX idx_game_history_type (game_type)
    )`);

    dbWrapper.run(`CREATE TABLE IF NOT EXISTS categories (
        id INT AUTO_INCREMENT PRIMARY KEY, key_name VARCHAR(255) UNIQUE NOT NULL,
        display_name VARCHAR(255) NOT NULL, emojis TEXT NOT NULL,
        image_url VARCHAR(500), repr_emoji VARCHAR(20)
    )`, [], () => {
        dbWrapper.get('SELECT COUNT(*) as count FROM categories', (err, row) => {
            if (row && row.count === 0) populateDefaultCategories(dbWrapper);
        });
    });

    dbWrapper.run(`CREATE TABLE IF NOT EXISTS user_achievements (
        user_id INT NOT NULL, achievement_key VARCHAR(64) NOT NULL,
        achieved_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY unique_ach (user_id, achievement_key),
        INDEX idx_ach_user (user_id)
    )`);

    dbWrapper.run(`CREATE TABLE IF NOT EXISTS friends (
        id INT AUTO_INCREMENT PRIMARY KEY,
        requester_id INT NOT NULL,
        addressee_id INT NOT NULL,
        status VARCHAR(20) DEFAULT 'pending',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY unique_friend (requester_id, addressee_id),
        INDEX idx_friends_req (requester_id),
        INDEX idx_friends_addr (addressee_id)
    )`);

    dbWrapper.run(`CREATE TABLE IF NOT EXISTS direct_messages (
        id INT AUTO_INCREMENT PRIMARY KEY,
        sender_id INT NOT NULL,
        receiver_id INT NOT NULL,
        content TEXT NOT NULL,
        is_read TINYINT DEFAULT 0,
        edited TINYINT DEFAULT 0,
        reply_to INT NULL,
        reply_name VARCHAR(64) NULL,
        reply_text VARCHAR(180) NULL,
        kind VARCHAR(20) DEFAULT 'text',
        sent_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_dm_conv (sender_id, receiver_id),
        INDEX idx_dm_recv (receiver_id, is_read)
    )`);

    dbWrapper.run(`CREATE TABLE IF NOT EXISTS user_categories (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL, username VARCHAR(255) NOT NULL,
        key_name VARCHAR(255) UNIQUE NOT NULL,
        display_name VARCHAR(255) NOT NULL, emojis TEXT NOT NULL,
        image_url VARCHAR(500), repr_emoji VARCHAR(20),
        status VARCHAR(20) DEFAULT 'pending',
        submitted_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        reviewed_by INT, reviewed_at DATETIME,
        INDEX idx_uc_status (status)
    )`);

    dbWrapper.run(`CREATE TABLE IF NOT EXISTS shop_items (
        id INT AUTO_INCREMENT PRIMARY KEY,
        item_key VARCHAR(64) UNIQUE NOT NULL,
        category VARCHAR(32) NOT NULL,
        name VARCHAR(128) NOT NULL,
        price_mc INT NOT NULL DEFAULT 0,
        rarity VARCHAR(16) DEFAULT 'common',
        preview_data TEXT DEFAULT '{}',
        is_active TINYINT DEFAULT 1,
        INDEX idx_shop_cat (category)
    )`, () => populateDefaultShopItems(dbWrapper));

    dbWrapper.run(`CREATE TABLE IF NOT EXISTS user_inventory (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL,
        item_key VARCHAR(64) NOT NULL,
        purchased_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY unique_inv (user_id, item_key),
        INDEX idx_inv_user (user_id)
    )`);

    dbWrapper.run(`CREATE TABLE IF NOT EXISTS user_quests (
        user_id INT NOT NULL,
        quest_date DATE NOT NULL,
        quest_key VARCHAR(32) NOT NULL,
        progress INT NOT NULL DEFAULT 0,
        claimed TINYINT NOT NULL DEFAULT 0,
        UNIQUE KEY unique_user_quest (user_id, quest_date, quest_key)
    )`);

    dbWrapper.run(`CREATE TABLE IF NOT EXISTS server_settings (
        \`key\` VARCHAR(128) PRIMARY KEY, value TEXT NOT NULL
    )`);
    dbWrapper.run(`CREATE TABLE IF NOT EXISTS server_announcements (
        id INT AUTO_INCREMENT PRIMARY KEY, text TEXT NOT NULL,
        coins_reward INT DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);
    dbWrapper.run(`CREATE TABLE IF NOT EXISTS announcement_claims (
        user_id INT NOT NULL, announcement_id INT NOT NULL,
        claimed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, announcement_id)
    )`);
    // Отзыв конкретных HTTP-сессий на уровне БД (аудит 4, P2): логаут пишет
    // SHA-256 от sessionID сюда ДО уничтожения сессии в сторе — если destroy
    // в Redis упал, украденная копия cookie всё равно отклоняется
    // sessionRevocation-мидлварой. Миграция 007 создаёт ту же таблицу —
    // для обновляемой установки обе записи идемпотентны (образец — coin_awards).
    dbWrapper.run(`CREATE TABLE IF NOT EXISTS revoked_sessions (
        session_hash CHAR(64) PRIMARY KEY,
        revoked_at BIGINT NOT NULL
    )`);
    // История рейтинга: дельты Elo по матчам (графики, анти-фарм).
    // game_type — какой игрой набрана дельта (NULL = «Память», чей Elo живёт
    // в колонках users; у остальных игр — user_game_ratings)
    dbWrapper.run(`CREATE TABLE IF NOT EXISTS rating_history (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL, opponent_id INT NULL,
        delta INT NOT NULL, new_rating INT NOT NULL,
        result VARCHAR(10) NOT NULL,
        created_at BIGINT NOT NULL,
        game_type VARCHAR(32) NULL,
        INDEX idx_rating_history_user_time (user_id, created_at),
        INDEX idx_rating_history_pair (user_id, opponent_id, created_at)
    )`);
    // Пер-игровые рейтинги (Elo на каждую игру, кроме «Памяти»: её рейтинг —
    // колонки users.rating*, исторически). Строка создаётся при первом
    // рейтинговом матче игры (INSERT IGNORE в ratingService).
    dbWrapper.run(`CREATE TABLE IF NOT EXISTS user_game_ratings (
        user_id INT NOT NULL,
        game_type VARCHAR(32) NOT NULL,
        rating INT DEFAULT 1500,
        rating_games INT DEFAULT 0,
        rating_win_streak INT DEFAULT 0,
        rating_loss_streak INT DEFAULT 0,
        peak_rating INT DEFAULT 1500,
        updated_at BIGINT NULL,
        PRIMARY KEY (user_id, game_type),
        INDEX idx_ugr_game (game_type, rating DESC)
    )`);
    // Плановые сбросы рейтинга (запускаются админом, переживают рестарт)
    dbWrapper.run(`CREATE TABLE IF NOT EXISTS rating_resets (
        id INT AUTO_INCREMENT PRIMARY KEY,
        scheduled_at BIGINT NOT NULL,
        status VARCHAR(20) DEFAULT 'scheduled',
        created_by INT NULL,
        created_at BIGINT NOT NULL,
        executed_at BIGINT NULL
    )`);
    // Журнал начислений монет: UNIQUE(user_id, ref) делает повторное начисление
    // того же события невозможным (идемпотентность наград, см. coinsService).
    // Миграция 004 создаёт ту же таблицу — для установки, обновляемой с кодом,
    // обе записи идемпотентны и не конфликтуют.
    dbWrapper.run(`CREATE TABLE IF NOT EXISTS coin_awards (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL,
        ref VARCHAR(64) NOT NULL,
        amount INT NOT NULL,
        reason VARCHAR(32) NULL,
        created_at BIGINT NOT NULL,
        UNIQUE KEY uq_coin_award (user_id, ref),
        INDEX idx_coin_awards_user (user_id, created_at),
        CONSTRAINT fk_coin_awards_user FOREIGN KEY (user_id)
            REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB`);
    [
        ['server_info', ''], ['server_info_ts', '0'], ['registration_admin_lock', '1'], ['hint_limit', '3'],
        ['hint_cost_reveal_one', '30'], ['hint_cost_reveal_pair', '50'],
        ['hint_cost_extra_turn', '40'],
        // Подсказки «Сапёра-дуэли»: безопасная клетка / указать мину
        ['hint_cost_ms_safe', '25'], ['hint_cost_ms_mine', '45']
    ].forEach(([key, value]) => dbWrapper.run(
        'INSERT IGNORE INTO server_settings (`key`, value) VALUES (?, ?)', [key, value]
    ));

    // Idempotent upgrades for databases created by older versions.
    const mysqlColumns = [
        ['users', 'chat_muted_until', 'BIGINT DEFAULT 0'],
        ['users', 'chat_violations', 'INT DEFAULT 0'],
        ['users', 'chat_disabled', 'TINYINT DEFAULT 0'],
        ['users', 'coins', 'INT DEFAULT 0'],
        ['users', 'last_daily_bonus', 'DATE NULL'],
        ['users', 'daily_streak', 'INT DEFAULT 0'],
        ['users', 'gender', 'VARCHAR(20) NULL'],
        ['users', 'win_streak', 'INT DEFAULT 0'],
        ['users', 'best_streak', 'INT DEFAULT 0'],
        // Рейтинговая система (Elo): база 1500, калибровка первые 10 матчей
        ['users', 'rating', 'INT DEFAULT 1500'],
        ['users', 'rating_games', 'INT DEFAULT 0'],
        ['users', 'peak_rating', 'INT DEFAULT 1500'],
        ['users', 'rating_win_streak', 'INT DEFAULT 0'],
        ['users', 'rating_loss_streak', 'INT DEFAULT 0'],
        // Версия сессий для отзыва: инкрементируется при сбросе/смене пароля,
        // сессии со старым значением отклоняются (middleware/sessionRevocation)
        ['users', 'sess_ver', 'INT DEFAULT 0'],
        ['users', 'active_card_skin', "VARCHAR(64) DEFAULT 'card_default'"],
        ['users', 'active_board_bg', "VARCHAR(64) DEFAULT 'bg_default'"],
        ['users', 'active_match_color', "VARCHAR(64) DEFAULT 'color_blue'"],
        ['users', 'active_avatar_frame', "VARCHAR(64) DEFAULT 'frame_none'"],
        ['users', 'active_title', "VARCHAR(64) DEFAULT 'title_none'"],
        ['users', 'active_name_color', "VARCHAR(64) DEFAULT 'name_default'"],
        ['users', 'active_mine_skin', "VARCHAR(64) DEFAULT 'mine_default'"],
        ['categories', 'image_url', 'VARCHAR(500)'],
        ['categories', 'repr_emoji', 'VARCHAR(20)'],
        ['user_categories', 'image_url', 'VARCHAR(500)'],
        ['user_categories', 'repr_emoji', 'VARCHAR(20)'],
        ['direct_messages', 'edited', 'TINYINT DEFAULT 0'],
        ['direct_messages', 'reply_to', 'INT NULL'],
        ['direct_messages', 'reply_name', 'VARCHAR(64) NULL'],
        ['direct_messages', 'reply_text', 'VARCHAR(180) NULL'],
        ['direct_messages', 'kind', "VARCHAR(20) DEFAULT 'text'"],
        ['leaderboard', 'user_id', 'INT NULL']
    ];
    mysqlColumns.forEach(([table, column, definition]) => {
        dbWrapper.get(
            'SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
            [table, column],
            (err, row) => {
                if (!err && !row) dbWrapper.run(`ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${definition}`);
            }
        );
    });
    // MariaDB поддерживает CREATE INDEX IF NOT EXISTS
    dbWrapper.run('CREATE INDEX IF NOT EXISTS idx_leaderboard_user ON leaderboard(user_id)');
}

function populateDefaultShopItems(dbAdapter) {
    const items = [
        // card_skin
        ['card_default',  'card_skin',    'Classic Blue',  0,    'common',    '{"css_class":"","preview_bg":"#1283b9"}'],
        ['card_purple',   'card_skin',    'Neon Purple',   150,  'rare',      '{"css_class":"card-purple","preview_bg":"#6a0dad"}'],
        ['card_fire',     'card_skin',    'Fire',          300,  'epic',      '{"css_class":"card-fire","preview_bg":"#ff4500","preview_bg2":"#ff8c00"}'],
        ['card_galaxy',   'card_skin',    'Galaxy',        500,  'epic',      '{"css_class":"card-galaxy","preview_bg":"#0d0221","preview_bg2":"#2d1b69"}'],
        ['card_gold',     'card_skin',    'Gold VIP',      800,  'legendary', '{"css_class":"card-gold","preview_bg":"#b8860b","preview_bg2":"#ffd700"}'],
        // board_bg
        ['bg_default',   'board_bg',     'Metro Black',   0,    'common',    '{"css_class":"","preview_bg":"#000000"}'],
        ['bg_space',     'board_bg',     'Deep Space',    200,  'rare',      '{"css_class":"bg-space","preview_bg":"#0d0221","preview_bg2":"#1a0a3a"}'],
        ['bg_grid',      'board_bg',     'Cyber Grid',    350,  'epic',      '{"css_class":"bg-grid","preview_bg":"#000820"}'],
        ['bg_forest',    'board_bg',     'Forest Dark',   250,  'rare',      '{"css_class":"bg-forest","preview_bg":"#0a1f0a","preview_bg2":"#1a3a1a"}'],
        // match_color
        ['color_blue',   'match_color',  'Classic Blue',  0,    'common',    '{"color":"#1283b9"}'],
        ['color_purple', 'match_color',  'Royal Purple',  200,  'rare',      '{"color":"#8B5CF6"}'],
        ['color_green',  'match_color',  'Emerald',       200,  'rare',      '{"color":"#10B981"}'],
        ['color_red',    'match_color',  'Crimson',       250,  'rare',      '{"color":"#EF4444"}'],
        ['color_gold',   'match_color',  'Gold',          500,  'epic',      '{"color":"#F59E0B"}'],
        ['color_cyan',   'match_color',  'Neon Cyan',     300,  'rare',      '{"color":"#06B6D4"}'],
        // avatar_frame
        ['frame_none',     'avatar_frame', 'Нет',         0,   'common',    '{"css_class":""}'],
        ['frame_silver',   'avatar_frame', 'Silver Ring',  150, 'rare',      '{"css_class":"frame-silver"}'],
        ['frame_gold',     'avatar_frame', 'Gold Ring',    400, 'epic',      '{"css_class":"frame-gold"}'],
        ['frame_neon',     'avatar_frame', 'Neon Glow',    300, 'rare',      '{"css_class":"frame-neon"}'],
        ['frame_champion', 'avatar_frame', 'Champion',     600, 'legendary', '{"css_class":"frame-champion"}'],
        // title
        ['title_none',    'title', 'Нет',        0,    'common',    '{"css_class":"shop-title-none","label":""}'],
        ['title_veteran', 'title', 'Ветеран',    300,  'rare',      '{"css_class":"shop-title-veteran","label":"Ветеран","color":"#1283b9"}'],
        ['title_master',  'title', 'Мастер',     500,  'epic',      '{"css_class":"shop-title-master","label":"Мастер","color":"#9333ea"}'],
        ['title_legend',  'title', 'Легенда',    800,  'legendary', '{"css_class":"shop-title-legend","label":"Легенда","color":"#f09609"}'],
        ['title_king',    'title', 'Metro King', 1500, 'legendary', '{"css_class":"shop-title-king","label":"Metro King","color":"#ffd700"}'],
        ['card_aurora', 'card_skin', 'Aurora', 420, 'epic', '{"preview_bg":"#0ea5e9","preview_bg2":"#a855f7","card_symbol":"✦","name_ru":"Северное сияние","name_en":"Aurora","description_ru":"Переливающаяся рубашка карт в оттенках северного сияния.","description_en":"A shifting card back inspired by the northern lights."}'],
        ['bg_sunset', 'board_bg', 'Neon Sunset', 380, 'epic', '{"preview_bg":"#27144f","preview_bg2":"#f97316","name_ru":"Неоновый закат","name_en":"Neon Sunset","description_ru":"Тёплый градиентный фон игровой доски.","description_en":"A warm gradient for the game board."}'],
        ['color_mint', 'match_color', 'Mint Pulse', 280, 'rare', '{"color":"#34D399","name_ru":"Мятный импульс","name_en":"Mint Pulse","description_ru":"Мятный цвет для отметок совпавших пар.","description_en":"A fresh mint tone for matched pairs."}'],
        ['frame_ember', 'avatar_frame', 'Ember Ring', 360, 'epic', '{"css_class":"frame-ember","name_ru":"Искра","name_en":"Ember Ring","description_ru":"Тёплая светящаяся рамка аватара.","description_en":"A warm glowing avatar frame."}'],
        ['title_trailblazer', 'title', 'Trailblazer', 650, 'epic', '{"css_class":"shop-title-veteran","label":"Первопроходец","color":"#38bdf8","name_ru":"Первопроходец","name_en":"Trailblazer","description_ru":"Звание для тех, кто первым открывает новые категории.","description_en":"A title for players who are first to discover new categories."}'],
        ['name_default', 'name_color', 'Classic White', 0, 'common', '{"color":"#ffffff","name_ru":"Классический белый","name_en":"Classic White","description_ru":"Стандартный цвет имени.","description_en":"The standard player-name color."}'],
        ['name_sky', 'name_color', 'Skyline', 180, 'rare', '{"color":"#38bdf8","name_ru":"Голубой неон","name_en":"Skyline","description_ru":"Подсвечивает имя холодным голубым оттенком.","description_en":"A crisp sky-blue highlight for your name."}'],
        ['name_lime', 'name_color', 'Signal Lime', 220, 'rare', '{"color":"#a3e635","name_ru":"Сигнальный лайм","name_en":"Signal Lime","description_ru":"Яркий лаймовый цвет имени.","description_en":"A bright lime tone for your name."}'],
        ['name_rose', 'name_color', 'Rose Pulse', 240, 'rare', '{"color":"#fb7185","name_ru":"Розовый импульс","name_en":"Rose Pulse","description_ru":"Мягкий розовый цвет имени.","description_en":"A soft rose color for your name."}'],
        ['name_amber', 'name_color', 'Amber Signal', 300, 'epic', '{"color":"#fbbf24","name_ru":"Янтарный сигнал","name_en":"Amber Signal","description_ru":"Янтарный акцент, заметный в чате и матче.","description_en":"An amber accent visible in chat and matches."}'],
        ['name_violet', 'name_color', 'Violet Line', 320, 'epic', '{"color":"#c084fc","name_ru":"Фиолетовая линия","name_en":"Violet Line","description_ru":"Фиолетовый цвет имени для профиля и игры.","description_en":"A violet name color for your profile and games."}'],
        // mine_skin — символ захваченных мин в «Сапёре-дуэли»
        ['mine_default',  'mine_skin', 'Classic Mine', 0,   'common',    '{"symbol":"💣","name_ru":"Классическая мина","name_en":"Classic Mine","description_ru":"Стандартная мина сапёра.","description_en":"The classic minesweeper charge."}'],
        ['mine_dynamite', 'mine_skin', 'Динамит',      120, 'rare',      '{"symbol":"🧨","name_ru":"Динамит","name_en":"Dynamite","description_ru":"Тротиловая шашка вместо мины.","description_en":"A dynamite charge instead of a mine."}'],
        ['mine_skull',    'mine_skin', 'Череп',        180, 'rare',      '{"symbol":"☠️","name_ru":"Череп","name_en":"Skull","description_ru":"Опасная находка в туннеле.","description_en":"A dangerous find in the tunnel."}'],
        ['mine_alien',    'mine_skin', 'Пришелец',     250, 'epic',      '{"symbol":"👾","name_ru":"Пришелец","name_en":"Alien","description_ru":"Кто-то оставил инопланетный артефакт на путях.","description_en":"Someone left an alien artifact on the tracks."}'],
        ['mine_ufo',      'mine_skin', 'НЛО',          300, 'epic',      '{"symbol":"🛸","name_ru":"НЛО","name_en":"UFO","description_ru":"Неопознанный объект под платформой.","description_en":"An unidentified object under the platform."}'],
    ];

    const stmt = 'INSERT IGNORE INTO shop_items (item_key, category, name, price_mc, rarity, preview_data) VALUES (?, ?, ?, ?, ?, ?)';
    items.forEach(row => dbAdapter.run(stmt, row));
}

function populateDefaultCategories(dbAdapter) {
    const defaults = [
        ['animals', 'Животные', '🐶,🐱,🐭,🐹,🐰,🦊,🐻,🐼,🐨,🐯,🦁,🐮,🐷,🐸,🐵,🐔,🐧,🐦'],
        ['objects', 'Объекты', '💍,📱,💻,⌨️,💎,🛒,💣,👓,🎮,🏐,💾,👑,📀,📼,📷,📹,🚽,🏠'],
        ['food', 'Еда', '🍏,🍎,🍐,🍊,🍋,🍌,🍉,🍇,🍓,🍈,🍒,🍑,🥭,🍍,🥥,🥝,🍅,🍆'],
        ['clocks', 'Часы', '🕐,🕑,🕒,🕓,🕔,🕕,🕖,🕗,🕘,🕙,🕚,🕛,🕜,🕝,🕞,🕟,🕠,🕡'],
        ['transport', 'Транспорт', '🚗,🚢,🚙,🚂,🚎,🛹,🚓,🚑,🚒,🚐,🚄,🚛,🚜,🛴,🚲,🛵,🚀,🛸'],
        ['smails', 'Смайлы', '😀,😁,😂,🤣,😃,😄,😅,😆,😉,😊,😋,😎,😍,😘,🥰,😗,😶,😪'],
        ['stars', 'Звезды', '⛎,♈,♉,♊,♋,♌,♍,♎,♏,♐,♑,♒,♓,🈳,🛐,🔯,🕎,🈚'],
        ['hearts', 'Сердца', '❤,🧡,💛,💚,💙,💜,🤎,🖤,🤍,💔,❣,💕,💞,💓,💗,💖,💘,💝']
    ];

    const placeholders = defaults.map(() => '(?, ?, ?)').join(', ');
    dbAdapter.run(`INSERT INTO categories (key_name, display_name, emojis) VALUES ${placeholders}`, defaults.flat());
}

const REQUIRED_TABLES = [
    'users',
    'leaderboard',
    'user_card_stats',
    'game_history',
    'categories',
    'user_achievements',
    'friends',
    'direct_messages',
    'user_categories',
    'user_inventory',
    'user_quests',
    'shop_items',
    'server_settings',
    'server_announcements',
    'announcement_claims',
    'rating_history',
    'rating_resets',
    'user_game_ratings',
    'coin_awards'
];

const REQUIRED_COLUMNS = {
    users: ['id', 'username', 'password', 'is_admin', 'coins', 'last_daily_bonus', 'daily_streak', 'active_card_skin', 'active_board_bg', 'active_match_color', 'active_avatar_frame', 'active_title', 'sess_ver'],
    leaderboard: ['id', 'user_id', 'username', 'category', 'score', 'date'],
    game_history: ['id', 'player1_id', 'player2_id', 'winner_id', 'is_bot_game', 'failed_flips', 'max_combo', 'grid_size', 'played_at'],
    categories: ['id', 'key_name', 'display_name', 'emojis', 'image_url', 'repr_emoji'],
    user_categories: ['id', 'key_name', 'display_name', 'emojis', 'image_url', 'repr_emoji'],
    shop_items: ['id', 'item_key', 'category', 'price_mc', 'is_active'],
    user_quests: ['user_id', 'quest_date', 'quest_key', 'progress', 'claimed'],
    server_settings: ['key', 'value']
};

function queryAll(sql, params = []) {
    return new Promise((resolve, reject) => {
        dbWrapper.all(sql, params, (err, rows) => err ? reject(err) : resolve(rows || []));
    });
}

async function inspectSchema() {
    const placeholders = REQUIRED_TABLES.map(() => '?').join(', ');
    const rows = await queryAll(
        `SELECT TABLE_NAME AS name
         FROM INFORMATION_SCHEMA.TABLES
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${placeholders})`,
        REQUIRED_TABLES
    );
    const tableNames = new Set(rows.map(row => row.name || row.TABLE_NAME));
    const missingTables = REQUIRED_TABLES.filter(name => !tableNames.has(name));
    if (missingTables.length) return { ready: false, missingTables, missingColumns: [] };

    const missingColumns = [];
    for (const [table, required] of Object.entries(REQUIRED_COLUMNS)) {
        const cols = await queryAll(
            `SELECT COLUMN_NAME AS name
             FROM INFORMATION_SCHEMA.COLUMNS
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
            [table]
        );
        const existing = new Set(cols.map(row => row.name || row.COLUMN_NAME));
        for (const column of required) {
            if (!existing.has(column)) missingColumns.push(`${table}.${column}`);
        }
    }
    return { ready: missingColumns.length === 0, missingTables: [], missingColumns };
}

let readyWaitPromise = null;
dbWrapper.waitForReady = function({ timeoutMs = 30000, retryMs = 100 } = {}) {
    if (dbWrapper.isReady) return Promise.resolve();
    if (readyWaitPromise) return readyWaitPromise;

    const startedAt = Date.now();
    readyWaitPromise = new Promise((resolve, reject) => {
        let lastError = null;
        const poll = async () => {
            try {
                const status = await inspectSchema();
                if (status.ready) {
                    dbWrapper.isReady = true;
                    dbWrapper.readyAt = new Date().toISOString();
                    return resolve();
                }
                lastError = new Error(
                    `database schema is incomplete: ${[
                        ...(status.missingTables || []),
                        ...(status.missingColumns || [])
                    ].join(', ')}`
                );
            } catch (err) {
                lastError = err;
            }

            if (Date.now() - startedAt >= timeoutMs) {
                readyWaitPromise = null;
                return reject(new Error(`database readiness timeout: ${lastError?.message || 'unknown error'}`));
            }
            setTimeout(poll, retryMs);
        };
        poll();
    });
    return readyWaitPromise;
};

// Версионированные миграции (migrations/NNN_*.sql): применяются один раз
// после готовности базовой схемы, журнал — таблица schema_migrations.
// Хук стоит в конце файла: waitForReady присваивается выше по коду.
require('./db/migrator').schedule(dbWrapper);

module.exports = dbWrapper;
