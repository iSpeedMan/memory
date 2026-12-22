'use strict';

// Общий rate-limit стор (P3-покрытие ядра): redis-путь (PEXPIRE на первом
// попадании), деградация в память при сбое redis, окно/лимит в памяти,
// вытеснение старых бакетов при переполнении и очистка по таймеру.

const mockRedisState = { available: false };
jest.mock('../../services/redis', () => ({
    get isAvailable() { return mockRedisState.available; },
    incr: jest.fn(),
    pExpire: jest.fn(),
}));

const redis = require('../../services/redis');
const rateStore = require('../../utils/rateStore');

describe('hit: redis-путь', () => {
    beforeAll(() => { mockRedisState.available = true; });
    afterAll(() => {
        mockRedisState.available = false;
        redis.incr.mockReset();
        redis.pExpire.mockReset();
    });

    test('первое попадание ставит PEXPIRE с окном в миллисекундах', async () => {
        redis.incr.mockResolvedValueOnce(1);
        redis.pExpire.mockResolvedValueOnce(1);
        await expect(rateStore.hit('rs', 'k1', 300, 1)).resolves.toBe(true);
        expect(redis.pExpire).toHaveBeenCalledWith('metro:rs:rs:k1', 300);
    });

    test('окно 300 мс не округляется до секунды: 3 клика подряд', async () => {
        redis.incr.mockResolvedValueOnce(1).mockResolvedValueOnce(2).mockResolvedValueOnce(3);
        redis.pExpire.mockResolvedValue(1);
        await expect(rateStore.hit('rs', 'k2', 300, 2)).resolves.toBe(true);  // 1
        await expect(rateStore.hit('rs', 'k2', 300, 2)).resolves.toBe(true);  // 2
        await expect(rateStore.hit('rs', 'k2', 300, 2)).resolves.toBe(false); // 3 — лимит
    });

    test('сбой redis — деградация в память без ошибки', async () => {
        redis.incr.mockRejectedValueOnce(new Error('connection lost'));
        await expect(rateStore.hit('rs', 'k3', 1000, 5)).resolves.toBe(true);
        // Следующий вызов считает уже в памяти: тот же ключ, тот же бакет
        await expect(rateStore.hit('rs', 'k3', 1000, 1)).resolves.toBe(false);
    });
});

describe('hit: память (redis недоступен)', () => {
    beforeAll(() => { mockRedisState.available = false; });

    test('фиксированное окно и лимит', async () => {
        await expect(rateStore.hit('mem', 'w1', 50, 2)).resolves.toBe(true);
        await expect(rateStore.hit('mem', 'w1', 50, 2)).resolves.toBe(true);
        await expect(rateStore.hit('mem', 'w1', 50, 2)).resolves.toBe(false);
    });

    test('истёкшее окно открывается заново', async () => {
        await expect(rateStore.hit('mem', 'w2', 30, 1)).resolves.toBe(true);
        await expect(rateStore.hit('mem', 'w2', 30, 1)).resolves.toBe(false);
        await new Promise(r => setTimeout(r, 40));
        await expect(rateStore.hit('mem', 'w2', 30, 1)).resolves.toBe(true);
    });

    test('переполнение карты вытесняет самый старый бакет', async () => {
        const limit = 20000; // MAX_MEMORY_BUCKETS
        for (let i = 0; i < limit; i++) {
            await rateStore.hit('flood', 'id' + i, 60000, 1);
        }
        // Живой бакет первого ключа: лимит 1 уже выбран
        await expect(rateStore.hit('flood', 'id0', 60000, 1)).resolves.toBe(false);
        // Новый ключ при заполненной карте вытесняет самый старый бакет (id0)
        await expect(rateStore.hit('flood', 'extra', 60000, 1)).resolves.toBe(true);
        // Вытесненный id0 начинает с чистого счётчика
        await expect(rateStore.hit('flood', 'id0', 60000, 1)).resolves.toBe(true);
    });
});

describe('очистка мёртвых бакетов по таймеру', () => {
    test('интервал удаляет записи старше 10 минут даже внутри живого окна', async () => {
        jest.useFakeTimers({ now: Date.now() });
        try {
            let isolated = null;
            jest.isolateModules(() => { isolated = require('../../utils/rateStore'); });
            // Окно 30 минут: без очистки лимит держался бы весь интервал
            await isolated.hit('gc', 'a', 30 * 60 * 1000, 1);
            await expect(isolated.hit('gc', 'a', 30 * 60 * 1000, 1)).resolves.toBe(false);
            // +11 минут: запись старше 10 минут, интервал (60 с) её удаляет,
            // хотя само окно (30 мин) ещё живо
            jest.advanceTimersByTime(11 * 60 * 1000 + 1000);
            await expect(isolated.hit('gc', 'a', 30 * 60 * 1000, 1)).resolves.toBe(true);
        } finally {
            jest.useRealTimers();
        }
    });

    test('clearRateStoreTimer чистит память и не падает повторно', async () => {
        await rateStore.hit('clr', 'x', 60000, 1);
        expect(() => rateStore.clearRateStoreTimer()).not.toThrow();
        expect(() => rateStore.clearRateStoreTimer()).not.toThrow();
        // После очистки бакетов ключ снова разрешён (свежий бакет)
        await expect(rateStore.hit('clr', 'x', 60000, 1)).resolves.toBe(true);
    });
});
