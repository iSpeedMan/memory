'use strict';

// Тесты мини-шедулера фоновых задач. Тик ускорен через env до 50 мс,
// чтобы не ждать секунд в реальном времени.

process.env.SCHEDULER_TICK_MS = '50';
const scheduler = require('../../services/scheduler');

afterEach(() => {
    scheduler.stopAll(); // не оставлять задачи следующим тест-файлам (общий процесс)
});

test('задача срабатывает периодически, stopAll её снимает', async () => {
    let runs = 0;
    scheduler.add('test-periodic', 80, () => { runs += 1; });
    await new Promise(r => setTimeout(r, 300));
    const runsBeforeStop = runs;
    expect(runsBeforeStop).toBeGreaterThanOrEqual(2);
    scheduler.stopAll();
    await new Promise(r => setTimeout(r, 150));
    expect(runs).toBe(runsBeforeStop); // после stopAll больше не тикает
});

test('ошибка в задаче не ломает расписание', async () => {
    let calls = 0;
    scheduler.add('test-failing', 80, () => {
        calls += 1;
        throw new Error('boom');
    });
    await new Promise(r => setTimeout(r, 300));
    expect(calls).toBeGreaterThanOrEqual(2); // после ошибки задача продолжает работать
    const info = scheduler.list().find(j => j.name === 'test-failing');
    expect(info.lastError).toBe('boom');
});

test('число из задачи задаёт разовую задержку следующего запуска', async () => {
    let calls = 0;
    // Первый запуск через ~80 мс, затем пауза 5 секунд (больше окна теста)
    scheduler.add('test-override', 80, () => {
        calls += 1;
        return 5000;
    });
    await new Promise(r => setTimeout(r, 300));
    expect(calls).toBe(1); // второй запуск отложен на 5 с — в окно не попадает
});
