'use strict';
module.exports = {
    testEnvironment: 'node',
    testMatch: ['**/tests/**/*.test.js'],
    // Тесты работают на реальном MySQL (memorydb_test). Параллельные воркеры
    // конфликтовали бы на одних таблицах, поэтому строго один воркер.
    maxWorkers: 1,
    // Разовая подготовка базы + очистка перед каждым тестовым файлом.
    globalSetup: './tests/globalSetup.js',
    setupFiles: ['./tests/setup.js'],
    setupFilesAfterEnv: ['./tests/afterEnv.js'],
    // Пулы mysql2 держат соединения открытыми — позволяем jest завершаться.
    forceExit: true,
    collectCoverageFrom: [
        'utils/**/*.js',
        'services/gameLogic.js',
        'services/roomManager.js',
        'services/leaderboardService.js',
        'middleware/rateLimit.js',
        'middleware/csrf.js'
    ],
    coverageThreshold: {
        global: { branches: 30, functions: 30, lines: 30, statements: 30 }
    },
    testTimeout: 10000,
    clearMocks: true
};
