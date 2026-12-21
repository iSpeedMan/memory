'use strict';

// Jest исполняет этот файл перед каждым тестовым файлом (setupFiles):
// фиксируем окружение тестовой базы (memorydb_test, без Redis).
// Структуру таблиц создаёт db.js при первом require, данные чистят
// tests/globalSetup.js (один раз на прогон) и tests/afterEnv.js (перед файлом).

require('./testEnv').applyTestEnv();
