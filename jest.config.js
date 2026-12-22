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
        'services/shopService.js',
        'services/coinsService.js',
        'services/ratingService.js',
        'middleware/rateLimit.js',
        'middleware/csrf.js',
        'middleware/auth.js'
    ],
    coverageThreshold: {
        global: {
            // Порог 40 (этап 2.6). Запас по statements/lines большой (50.9/54.7),
            // branches — самый тонкий показатель (40.4), поэтому для него буфер 35:
            // одиночная непокрытая ветка не должна ронять весь деплой.
            statements: 40,
            branches: 35,
            functions: 40,
            lines: 40
        }
    },
    testTimeout: 10000,
    clearMocks: true
};
