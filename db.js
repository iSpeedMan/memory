const conf = require('./conf');
const path = require('path');

let dbWrapper = {
    type: conf.dbType,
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

if (conf.dbType === 'sqlite') {
    const sqlite3 = require('sqlite3').verbose();
    const rawFilename = conf.sqlite.filename;
    const dbPath = rawFilename === ':memory:' ? ':memory:' : path.resolve(__dirname, rawFilename);
    const db = new sqlite3.Database(dbPath);
    let sqliteTransactionQueue = Promise.resolve();

    dbWrapper.run = function(sql, params, callback) {
        if (typeof params === 'function') { callback = params; params = []; }
        db.run(sql, params, function(err) {
            if (callback) callback.call(this, err);
        });
    };
    dbWrapper.get = function(sql, params, callback) {
        if (typeof params === 'function') { callback = params; params = []; }
        db.get(sql, params, callback);
    };
    dbWrapper.all = function(sql, params, callback) {
        if (typeof params === 'function') { callback = params; params = []; }
        db.all(sql, params, callback);
    };
    dbWrapper.close = function(callback) { db.close(callback); };
    dbWrapper.end = function() {
        return new Promise((resolve, reject) => { db.close(err => err ? reject(err) : resolve()); });
    };
    dbWrapper.backup = function(destination) {
        return runSQLiteBackup(db, destination);
    };
    dbWrapper.transaction = function(work) {
        const executeTransaction = async () => {
            let transactionStarted = false;
            try {
                await callbackToPromise(db.run, db, 'BEGIN IMMEDIATE', []);
                transactionStarted = true;
                const tx = {
                    run: async (sql, params = []) => {
                        const out = await callbackToPromise(db.run, db, sql, params);
                        return { ...out.result, changes: out.context.changes, lastID: out.context.lastID };
                    },
                    get: async (sql, params = []) => (await callbackToPromise(db.get, db, sql, params)).result,
                    all: async (sql, params = []) => (await callbackToPromise(db.all, db, sql, params)).result
                };
                const result = await work(tx);
                await callbackToPromise(db.run, db, 'COMMIT', []);
                transactionStarted = false;
                return result;
            } catch (err) {
                if (transactionStarted) {
                    try { await callbackToPromise(db.run, db, 'ROLLBACK', []); } catch (_) {}
                }
                throw err;
            }
        };

        // SQLite uses one connection here. Concurrent transactions on that
        // connection otherwise interleave BEGIN statements and fail as nested.
        const queuedTransaction = sqliteTransactionQueue.then(executeTransaction, executeTransaction);
        sqliteTransactionQueue = queuedTransaction.then(() => undefined, () => undefined);
        return queuedTransaction;
    };

    db.serialize(() => {
        db.run('PRAGMA journal_mode=WAL');
        db.run('PRAGMA synchronous=NORMAL');
        db.run('PRAGMA cache_size=-65536');      // 64 MB page cache
        db.run('PRAGMA temp_store=MEMORY');
        db.run('PRAGMA mmap_size=268435456');    // 256 MB memory-mapped I/O
        db.run('PRAGMA wal_autocheckpoint=1000');// checkpoint каждые 1000 страниц
        db.run('PRAGMA busy_timeout=5000');      // ждём до 5 с вместо SQLITE_BUSY

        db.run(`CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT UNIQUE NOT NULL, password TEXT NOT NULL, email TEXT,
            is_admin INTEGER DEFAULT 0, avatar TEXT DEFAULT '😶',
            theme TEXT DEFAULT 'dark', language TEXT DEFAULT 'auto',
            reset_token TEXT, reset_expires INTEGER
        )`);

        const neededUserCols = [
            { name: 'email',             sql: "ALTER TABLE users ADD COLUMN email TEXT" },
            { name: 'is_admin',          sql: "ALTER TABLE users ADD COLUMN is_admin INTEGER DEFAULT 0" },
            { name: 'avatar',            sql: "ALTER TABLE users ADD COLUMN avatar TEXT DEFAULT '😶'" },
            { name: 'theme',             sql: "ALTER TABLE users ADD COLUMN theme TEXT DEFAULT 'dark'" },
            { name: 'language',          sql: "ALTER TABLE users ADD COLUMN language TEXT DEFAULT 'auto'" },
            { name: 'reset_token',       sql: "ALTER TABLE users ADD COLUMN reset_token TEXT" },
            { name: 'reset_expires',     sql: "ALTER TABLE users ADD COLUMN reset_expires INTEGER" },
            { name: 'chat_muted_until',  sql: "ALTER TABLE users ADD COLUMN chat_muted_until INTEGER DEFAULT 0" },
            { name: 'chat_violations',   sql: "ALTER TABLE users ADD COLUMN chat_violations INTEGER DEFAULT 0" },
            { name: 'chat_disabled',     sql: "ALTER TABLE users ADD COLUMN chat_disabled INTEGER DEFAULT 0" },
            { name: 'coins',             sql: "ALTER TABLE users ADD COLUMN coins INTEGER DEFAULT 0" },
            { name: 'last_daily_bonus',  sql: "ALTER TABLE users ADD COLUMN last_daily_bonus TEXT DEFAULT NULL" },
            { name: 'daily_streak',      sql: "ALTER TABLE users ADD COLUMN daily_streak INTEGER DEFAULT 0" },
            { name: 'gender',            sql: "ALTER TABLE users ADD COLUMN gender TEXT DEFAULT NULL" },
            { name: 'win_streak',        sql: "ALTER TABLE users ADD COLUMN win_streak INTEGER DEFAULT 0" },
            { name: 'best_streak',       sql: "ALTER TABLE users ADD COLUMN best_streak INTEGER DEFAULT 0" },
            // Рейтинговая система (Elo): база 1500, калибровка первые 10 матчей
            { name: 'rating',            sql: "ALTER TABLE users ADD COLUMN rating INTEGER DEFAULT 1500" },
            { name: 'rating_games',      sql: "ALTER TABLE users ADD COLUMN rating_games INTEGER DEFAULT 0" },
            { name: 'peak_rating',       sql: "ALTER TABLE users ADD COLUMN peak_rating INTEGER DEFAULT 1500" },
            { name: 'rating_win_streak', sql: "ALTER TABLE users ADD COLUMN rating_win_streak INTEGER DEFAULT 0" },
            { name: 'rating_loss_streak', sql: "ALTER TABLE users ADD COLUMN rating_loss_streak INTEGER DEFAULT 0" }
        ];
        db.all('PRAGMA table_info(users)', [], (err, cols) => {
            if (err || !cols) return;
            const existing = new Set(cols.map(c => c.name));
            neededUserCols.forEach(col => {
                if (!existing.has(col.name)) db.run(col.sql);
            });
        });

        db.run(`CREATE TABLE IF NOT EXISTS leaderboard (
            id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER,
            username TEXT NOT NULL,
            category TEXT NOT NULL, score INTEGER NOT NULL, date DATETIME DEFAULT CURRENT_TIMESTAMP
        )`);

        db.run('CREATE INDEX IF NOT EXISTS idx_leaderboard_cat_score ON leaderboard(category, score DESC)');
        db.run('CREATE INDEX IF NOT EXISTS idx_leaderboard_score ON leaderboard(score DESC)');
        db.run('CREATE INDEX IF NOT EXISTS idx_leaderboard_username ON leaderboard(username)');
        db.run('CREATE INDEX IF NOT EXISTS idx_leaderboard_category ON leaderboard(category)');
        db.run('CREATE INDEX IF NOT EXISTS idx_leaderboard_user ON leaderboard(user_id)');

        // Idempotent upgrade: в старых базах у leaderboard нет user_id
        db.all('PRAGMA table_info(leaderboard)', [], (err, cols) => {
            if (err || !cols) return;
            if (!cols.find(c => c.name === 'user_id')) {
                db.run('ALTER TABLE leaderboard ADD COLUMN user_id INTEGER');
                db.run('CREATE INDEX IF NOT EXISTS idx_leaderboard_user ON leaderboard(user_id)');
            }
        });

        db.run(`CREATE TABLE IF NOT EXISTS user_card_stats (
            user_id INTEGER, category TEXT, card_value INTEGER, matches INTEGER DEFAULT 1,
            UNIQUE(user_id, category, card_value)
        )`);

        db.run(`CREATE TABLE IF NOT EXISTS game_history (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            player1_id INTEGER, player2_id INTEGER,
            player1_name TEXT NOT NULL, player2_name TEXT NOT NULL,
            player1_score INTEGER DEFAULT 0, player2_score INTEGER DEFAULT 0,
            winner_id INTEGER, category TEXT,
            is_bot_game INTEGER DEFAULT 0, bot_difficulty TEXT,
            failed_flips INTEGER DEFAULT 0, max_combo INTEGER DEFAULT 0, grid_size INTEGER DEFAULT 6,
            played_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )`);

        const neededHistCols = [
            { name: 'failed_flips', sql: 'ALTER TABLE game_history ADD COLUMN failed_flips INTEGER DEFAULT 0' },
            { name: 'max_combo',    sql: 'ALTER TABLE game_history ADD COLUMN max_combo INTEGER DEFAULT 0' },
            { name: 'grid_size',    sql: 'ALTER TABLE game_history ADD COLUMN grid_size INTEGER DEFAULT 6' }
        ];
        db.all('PRAGMA table_info(game_history)', [], (err, cols) => {
            if (err || !cols) return;
            const existing = new Set(cols.map(c => c.name));
            neededHistCols.forEach(col => {
                if (!existing.has(col.name)) db.run(col.sql);
            });
        });

        db.run('CREATE INDEX IF NOT EXISTS idx_game_history_p1 ON game_history(player1_id, played_at DESC)');
        db.run('CREATE INDEX IF NOT EXISTS idx_game_history_p2 ON game_history(player2_id, played_at DESC)');
        db.run('CREATE INDEX IF NOT EXISTS idx_game_history_date ON game_history(played_at DESC)');
        db.run('CREATE INDEX IF NOT EXISTS idx_card_stats_user_matches ON user_card_stats(user_id, matches DESC)');

        db.run(`CREATE TABLE IF NOT EXISTS categories (
            id INTEGER PRIMARY KEY AUTOINCREMENT, key_name TEXT UNIQUE NOT NULL,
            display_name TEXT NOT NULL, emojis TEXT NOT NULL, image_url TEXT
        )`, () => {
            db.get('SELECT COUNT(*) as count FROM categories', (err, row) => {
                if (row && row.count === 0) populateDefaultCategories(dbWrapper);
            });
            db.all('PRAGMA table_info(categories)', [], (err, cols) => {
                if (err || !cols) return;
                if (!cols.find(c => c.name === 'image_url')) db.run('ALTER TABLE categories ADD COLUMN image_url TEXT');
                if (!cols.find(c => c.name === 'repr_emoji')) db.run('ALTER TABLE categories ADD COLUMN repr_emoji TEXT');
            });
        });

        db.run(`CREATE TABLE IF NOT EXISTS user_achievements (
            user_id INTEGER NOT NULL,
            achievement_key TEXT NOT NULL,
            achieved_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(user_id, achievement_key)
        )`);
        db.run('CREATE INDEX IF NOT EXISTS idx_achievements_user ON user_achievements(user_id)');

        db.run(`CREATE TABLE IF NOT EXISTS user_quests (
            user_id INTEGER NOT NULL,
            quest_date TEXT NOT NULL,
            quest_key TEXT NOT NULL,
            progress INTEGER NOT NULL DEFAULT 0,
            claimed INTEGER NOT NULL DEFAULT 0,
            UNIQUE(user_id, quest_date, quest_key)
        )`);

        db.run(`CREATE TABLE IF NOT EXISTS server_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '')`);
        db.run(`INSERT OR IGNORE INTO server_settings (key, value) VALUES ('server_info', '')`);
        db.run(`INSERT OR IGNORE INTO server_settings (key, value) VALUES ('server_info_ts', '0')`);
        db.run(`INSERT OR IGNORE INTO server_settings (key, value) VALUES ('registration_admin_lock', '1')`);
        db.run(`INSERT OR IGNORE INTO server_settings (key, value) VALUES ('hint_limit', '3')`);
        db.run(`INSERT OR IGNORE INTO server_settings (key, value) VALUES ('hint_cost_reveal_one', '30')`);
        db.run(`INSERT OR IGNORE INTO server_settings (key, value) VALUES ('hint_cost_reveal_pair', '50')`);
        db.run(`INSERT OR IGNORE INTO server_settings (key, value) VALUES ('hint_cost_extra_turn', '40')`);

        db.run(`CREATE TABLE IF NOT EXISTS server_announcements (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            text TEXT NOT NULL DEFAULT '',
            coins_reward INTEGER DEFAULT 0,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )`);

        db.run(`CREATE TABLE IF NOT EXISTS announcement_claims (
            user_id INTEGER NOT NULL,
            announcement_id INTEGER NOT NULL,
            claimed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (user_id, announcement_id)
        )`);

        // История рейтинга: дельты Elo по матчам (графики, анти-фарм)
        db.run(`CREATE TABLE IF NOT EXISTS rating_history (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            opponent_id INTEGER,
            delta INTEGER NOT NULL,
            new_rating INTEGER NOT NULL,
            result TEXT NOT NULL,
            created_at INTEGER NOT NULL
        )`);
        db.run('CREATE INDEX IF NOT EXISTS idx_rating_history_user_time ON rating_history(user_id, created_at DESC)');
        db.run('CREATE INDEX IF NOT EXISTS idx_rating_history_pair ON rating_history(user_id, opponent_id, created_at)');

        // Плановые сбросы рейтинга (запускаются админом, переживают рестарт)
        db.run(`CREATE TABLE IF NOT EXISTS rating_resets (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            scheduled_at INTEGER NOT NULL,
            status TEXT DEFAULT 'scheduled',
            created_by INTEGER,
            created_at INTEGER NOT NULL,
            executed_at INTEGER
        )`);

        db.run(`CREATE TABLE IF NOT EXISTS friends (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            requester_id INTEGER NOT NULL,
            addressee_id INTEGER NOT NULL,
            status TEXT DEFAULT 'pending',
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(requester_id, addressee_id)
        )`);
        db.run('CREATE INDEX IF NOT EXISTS idx_friends_requester ON friends(requester_id)');
        db.run('CREATE INDEX IF NOT EXISTS idx_friends_addressee ON friends(addressee_id)');

        db.run(`CREATE TABLE IF NOT EXISTS direct_messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            sender_id INTEGER NOT NULL,
            receiver_id INTEGER NOT NULL,
            content TEXT NOT NULL,
            is_read INTEGER DEFAULT 0,
            edited INTEGER DEFAULT 0,
            reply_to INTEGER,
            reply_name TEXT,
            reply_text TEXT,
            kind TEXT DEFAULT 'text',
            sent_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )`);
        db.run('CREATE INDEX IF NOT EXISTS idx_dm_conv ON direct_messages(sender_id, receiver_id)');
        db.run('CREATE INDEX IF NOT EXISTS idx_dm_recv ON direct_messages(receiver_id, is_read)');

        // Idempotent upgrade: в старых базах у direct_messages нет edited/reply-колонок
        db.all('PRAGMA table_info(direct_messages)', [], (err, cols) => {
            if (err || !cols) return;
            const existing = new Set(cols.map(c => c.name));
            [
                ['edited',     'ALTER TABLE direct_messages ADD COLUMN edited INTEGER DEFAULT 0'],
                ['reply_to',   'ALTER TABLE direct_messages ADD COLUMN reply_to INTEGER'],
                ['reply_name', 'ALTER TABLE direct_messages ADD COLUMN reply_name TEXT'],
                ['reply_text', 'ALTER TABLE direct_messages ADD COLUMN reply_text TEXT'],
                ['kind',        "ALTER TABLE direct_messages ADD COLUMN kind TEXT DEFAULT 'text'"],
            ].forEach(([name, sql]) => {
                if (!existing.has(name)) db.run(sql);
            });
        });

        db.run(`CREATE TABLE IF NOT EXISTS user_categories (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            username TEXT NOT NULL,
            key_name TEXT UNIQUE NOT NULL,
            display_name TEXT NOT NULL,
            emojis TEXT NOT NULL,
            image_url TEXT,
            status TEXT DEFAULT 'pending',
            submitted_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            reviewed_by INTEGER,
            reviewed_at DATETIME
        )`);
        db.run('CREATE INDEX IF NOT EXISTS idx_user_categories_status ON user_categories(status)');
        db.all('PRAGMA table_info(user_categories)', [], (err, cols) => {
            if (err || !cols) return;
            if (!cols.find(c => c.name === 'image_url')) db.run('ALTER TABLE user_categories ADD COLUMN image_url TEXT');
            if (!cols.find(c => c.name === 'repr_emoji')) db.run('ALTER TABLE user_categories ADD COLUMN repr_emoji TEXT');
        });

        // Составные индексы для батчевых запросов достижений
        db.run('CREATE INDEX IF NOT EXISTS idx_gh_p1_pvp ON game_history(player1_id, is_bot_game, played_at DESC)');
        db.run('CREATE INDEX IF NOT EXISTS idx_gh_p2_pvp ON game_history(player2_id, is_bot_game, played_at DESC)');
        db.run('CREATE INDEX IF NOT EXISTS idx_gh_p1_cat ON game_history(player1_id, category)');
        db.run('CREATE INDEX IF NOT EXISTS idx_gh_p2_cat ON game_history(player2_id, category)');

        // ── Косметика / магазин ──────────────────────────────────────────────
        const neededCosmeticCols = [
            { name: 'active_card_skin',    sql: "ALTER TABLE users ADD COLUMN active_card_skin TEXT DEFAULT 'card_default'" },
            { name: 'active_board_bg',     sql: "ALTER TABLE users ADD COLUMN active_board_bg TEXT DEFAULT 'bg_default'" },
            { name: 'active_match_color',  sql: "ALTER TABLE users ADD COLUMN active_match_color TEXT DEFAULT 'color_blue'" },
            { name: 'active_avatar_frame', sql: "ALTER TABLE users ADD COLUMN active_avatar_frame TEXT DEFAULT 'frame_none'" },
            { name: 'active_title',        sql: "ALTER TABLE users ADD COLUMN active_title TEXT DEFAULT 'title_none'" },
            { name: 'active_name_color',   sql: "ALTER TABLE users ADD COLUMN active_name_color TEXT DEFAULT 'name_default'" },
        ];
        db.all('PRAGMA table_info(users)', [], (err, cols) => {
            if (err || !cols) return;
            const existing = new Set(cols.map(c => c.name));
            neededCosmeticCols.forEach(col => {
                if (!existing.has(col.name)) db.run(col.sql);
            });
        });

        db.run(`CREATE TABLE IF NOT EXISTS user_inventory (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            item_key TEXT NOT NULL,
            purchased_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(user_id, item_key)
        )`);
        db.run('CREATE INDEX IF NOT EXISTS idx_inventory_user ON user_inventory(user_id)');

        db.run(`CREATE TABLE IF NOT EXISTS shop_items (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            item_key TEXT UNIQUE NOT NULL,
            category TEXT NOT NULL,
            name TEXT NOT NULL,
            price_mc INTEGER NOT NULL DEFAULT 0,
            rarity TEXT DEFAULT 'common',
            preview_data TEXT DEFAULT '{}',
            is_active INTEGER DEFAULT 1
        )`, () => populateDefaultShopItems(dbWrapper));
    });

    // Периодически подсказываем SQLite обновить статистику запросов (раз в час)
    const _optimizeInterval = setInterval(() => {
        db.run('PRAGMA optimize');
    }, 60 * 60 * 1000);
    if (_optimizeInterval.unref) _optimizeInterval.unref();

} else if (conf.dbType === 'mysql') {
    const mysql = require('mysql2');
    const pool = mysql.createPool({ ...conf.mysql, waitForConnections: true, connectionLimit: 10, queueLimit: 0,
        // Даты как строки ('YYYY-MM-DD', 'YYYY-MM-DD HH:MM:SS') — тот же формат,
        // что хранила SQLite: сравнения дат в коде остаются строковыми.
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
    dbWrapper.end = function() {
        return new Promise((resolve, reject) => { pool.end(err => err ? reject(err) : resolve()); });
    };
    dbWrapper.backup = function() {
        return Promise.reject(new Error('Use mysqldump for MySQL backups'));
    };
    dbWrapper.transaction = function(work) {
        return new Promise((resolve, reject) => {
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
                        connection.rollback(() => {
                            connection.release();
                            reject(err);
                        });
                    }
                });
            });
        });
    };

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
        active_name_color VARCHAR(64) DEFAULT 'name_default'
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
        INDEX idx_p1 (player1_id), INDEX idx_p2 (player2_id), INDEX idx_date (played_at DESC)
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
    // История рейтинга: дельты Elo по матчам (графики, анти-фарм)
    dbWrapper.run(`CREATE TABLE IF NOT EXISTS rating_history (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL, opponent_id INT NULL,
        delta INT NOT NULL, new_rating INT NOT NULL,
        result VARCHAR(10) NOT NULL,
        created_at BIGINT NOT NULL,
        INDEX idx_rating_history_user_time (user_id, created_at),
        INDEX idx_rating_history_pair (user_id, opponent_id, created_at)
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
    [
        ['server_info', ''], ['server_info_ts', '0'], ['registration_admin_lock', '1'], ['hint_limit', '3'],
        ['hint_cost_reveal_one', '30'], ['hint_cost_reveal_pair', '50'],
        ['hint_cost_extra_turn', '40']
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
        ['users', 'active_card_skin', "VARCHAR(64) DEFAULT 'card_default'"],
        ['users', 'active_board_bg', "VARCHAR(64) DEFAULT 'bg_default'"],
        ['users', 'active_match_color', "VARCHAR(64) DEFAULT 'color_blue'"],
        ['users', 'active_avatar_frame', "VARCHAR(64) DEFAULT 'frame_none'"],
        ['users', 'active_title', "VARCHAR(64) DEFAULT 'title_none'"],
        ['users', 'active_name_color', "VARCHAR(64) DEFAULT 'name_default'"],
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
    ];

    const stmt = dbAdapter.type === 'mysql'
        ? 'INSERT IGNORE INTO shop_items (item_key, category, name, price_mc, rarity, preview_data) VALUES (?, ?, ?, ?, ?, ?)'
        : 'INSERT OR IGNORE INTO shop_items (item_key, category, name, price_mc, rarity, preview_data) VALUES (?, ?, ?, ?, ?, ?)';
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

    if (dbAdapter.type === 'mysql') {
        const placeholders = defaults.map(() => '(?, ?, ?)').join(', ');
        dbAdapter.run(`INSERT INTO categories (key_name, display_name, emojis) VALUES ${placeholders}`, defaults.flat());
    } else {
        const stmt = 'INSERT INTO categories (key_name, display_name, emojis) VALUES (?, ?, ?)';
        defaults.forEach(c => dbAdapter.run(stmt, c));
    }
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
    'announcement_claims'
];

const REQUIRED_COLUMNS = {
    users: ['id', 'username', 'password', 'is_admin', 'coins', 'last_daily_bonus', 'daily_streak', 'active_card_skin', 'active_board_bg', 'active_match_color', 'active_avatar_frame', 'active_title'],
    leaderboard: ['id', 'user_id', 'username', 'category', 'score', 'date'],
    game_history: ['id', 'player1_id', 'player2_id', 'winner_id', 'is_bot_game', 'failed_flips', 'max_combo', 'grid_size', 'played_at'],
    categories: ['id', 'key_name', 'display_name', 'emojis', 'image_url', 'repr_emoji'],
    user_categories: ['id', 'key_name', 'display_name', 'emojis', 'image_url', 'repr_emoji'],
    shop_items: ['id', 'item_key', 'category', 'price_mc', 'is_active'],
    user_quests: ['user_id', 'quest_date', 'quest_key', 'progress', 'claimed'],
    server_settings: ['key', 'value']
};

function runSQLiteBackup(database, destination) {
    return new Promise((resolve, reject) => {
        const backup = database.backup(destination);
        const step = () => {
            backup.step(-1, (err, done) => {
                if (err) return reject(err);
                if (done) return resolve(destination);
                step();
            });
        };
        step();
    });
}

function queryAll(sql, params = []) {
    return new Promise((resolve, reject) => {
        dbWrapper.all(sql, params, (err, rows) => err ? reject(err) : resolve(rows || []));
    });
}

async function inspectSchema() {
    const placeholders = REQUIRED_TABLES.map(() => '?').join(', ');
    let tableNames;
    if (dbWrapper.type === 'sqlite') {
        const rows = await queryAll(
            `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${placeholders})`,
            REQUIRED_TABLES
        );
        tableNames = new Set(rows.map(row => row.name));
    } else if (dbWrapper.type === 'mysql') {
        const rows = await queryAll(
            `SELECT TABLE_NAME AS name
             FROM INFORMATION_SCHEMA.TABLES
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (${placeholders})`,
            REQUIRED_TABLES
        );
        tableNames = new Set(rows.map(row => row.name));
    } else {
        throw new Error(`Unsupported database type: ${dbWrapper.type}`);
    }

    const missingTables = REQUIRED_TABLES.filter(name => !tableNames.has(name));
    if (missingTables.length) return { ready: false, missingTables, missingColumns: [] };

    const missingColumns = [];
    for (const [table, required] of Object.entries(REQUIRED_COLUMNS)) {
        let rows;
        if (dbWrapper.type === 'sqlite') {
            rows = await queryAll(`PRAGMA table_info(${table})`);
        } else {
            rows = await queryAll(
                `SELECT COLUMN_NAME AS name
                 FROM INFORMATION_SCHEMA.COLUMNS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
                [table]
            );
        }
        const existing = new Set(rows.map(row => row.name || row.COLUMN_NAME));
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

module.exports = dbWrapper;
