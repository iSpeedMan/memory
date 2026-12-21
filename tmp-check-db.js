// Диагностика реальной схемы (read-only, без запуска миграций db.js)
const sqlite3 = require('sqlite3');
const db = new sqlite3.Database('/var/www/memory/database.sqlite', sqlite3.OPEN_READONLY);
db.on('error', e => console.log('DB ERR:', e.message));
db.all("SELECT name, sql FROM sqlite_master WHERE name LIKE 'rating%'", [], (e, r) => {
    console.log('rating objects:', e ? 'ERR ' + e.message : JSON.stringify(r, null, 1));
    db.all('PRAGMA table_info(leaderboard)', [], (e2, r2) => {
        console.log('leaderboard cols:', e2 ? 'ERR ' + e2.message : JSON.stringify(r2.map(c => c.name)));
        db.all('PRAGMA table_info(users)', [], (e3, r3) => {
            console.log('users rating cols:', e3 ? 'ERR ' + e3.message : JSON.stringify(r3.map(c => c.name).filter(n => n.includes('rating'))));
            process.exit(0);
        });
    });
});
