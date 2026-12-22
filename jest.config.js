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
        'services/gameHistory.js',
        'middleware/rateLimit.js',
        'middleware/csrf.js',
        'middleware/auth.js',
        'middleware/sessionRevocation.js',
        'db/migrator.js'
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
        },
        // Ядро (аудит P3): деньги, рейтинг, финиш матча, отзыв сессий,
        // миграции схемы и общий rate-стор — жёсткие пороги на файл.
        './services/coinsService.js': { statements: 90, branches: 75, functions: 95, lines: 95 },
        './services/ratingService.js': { statements: 90, branches: 88, functions: 85, lines: 92 },
        './services/gameHistory.js': { statements: 90, branches: 80, functions: 90, lines: 95 },
        './middleware/sessionRevocation.js': { statements: 100, branches: 100, functions: 100, lines: 100 },
        './db/migrator.js': { statements: 90, branches: 75, functions: 90, lines: 90 },
        './utils/rateStore.js': { statements: 95, branches: 80, functions: 100, lines: 95 }
    },
    testTimeout: 10000,
    clearMocks: true
};
