const db = require('../db');

const DEFAULTS = { hint_limit: 3, hint_cost_reveal_one: 30, hint_cost_reveal_pair: 50, hint_cost_extra_turn: 40, hint_cost_ms_safe: 25, hint_cost_ms_mine: 45, win_coins_base: 30, suggest_cat_cost: 50, daily_base_reward: 5 };
const KEYS = Object.keys(DEFAULTS);

let _cache = { ...DEFAULTS };
let _loaded = false;

function load(cb) {
    db.all(`SELECT key, value FROM server_settings WHERE key IN (${KEYS.map(() => '?').join(',')})`, KEYS, (err, rows) => {
        if (!err && rows) {
            rows.forEach(r => {
                const v = parseInt(r.value, 10);
                if (Number.isFinite(v) && v >= 0) _cache[r.key] = v;
            });
        }
        _loaded = true;
        if (cb) cb();
    });
}

function get() { return _cache; }

function set(updates, cb) {
    const entries = Object.entries(updates).filter(([k]) => KEYS.includes(k));
    if (!entries.length) return cb && cb(null);
    let done = 0;
    let hadErr = null;
    entries.forEach(([key, val]) => {
        // Верхний кламп (аудит Memcoin-sweep, P3): без него админ-опечатка
        // вида win_coins_base=3000000000 роняла UPDATE баланса в транзакции
        // финиша (переполнение INT) — весь финиш откатывался, durable-журнал
        // ретраил вечно, матчи не записывались. 1 000 000 — щедрый потолок
        // для всех настраиваемых наград/цен.
        const v = Math.min(1000000, Math.max(0, parseInt(val, 10) || 0));
        const sql = 'INSERT INTO server_settings (`key`, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)';
        db.run(sql, [key, String(v)], (err) => {
            if (err) hadErr = err;
            else _cache[key] = v;
            if (++done === entries.length) cb && cb(hadErr);
        });
    });
}

load();

module.exports = { get, set, load };
