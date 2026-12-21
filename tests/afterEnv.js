'use strict';

// Хук для каждого тестового файла (setupFilesAfterEnv): дожидаемся готовности
// схемы и чистим данные всех таблиц. Раньше каждый файл получал собственную
// пустую in-memory SQLite; на MySQL ту же изоляцию даёт очистка перед файлом.

const db = require('../db');

beforeAll(async () => {
    await db.waitForReady();
    const tables = await new Promise((resolve, reject) => {
        db.all('SHOW TABLES', [], (err, rows) => (err ? reject(err) : resolve(rows || [])));
    });
    for (const row of tables) {
        const name = Object.values(row)[0];
        // Журнал миграций — часть схемы, а не тестовые данные: не чистим
        if (name === 'schema_migrations') continue;
        await new Promise((resolve, reject) => {
            db.run(`DELETE FROM \`${name}\``, [], (err) => (err ? reject(err) : resolve()));
        });
    }
}, 15000);
