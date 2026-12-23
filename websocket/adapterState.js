'use strict';

// Состояние Socket.IO Redis-adapter (аудит 4, P2). Redis-adapter нужен для
// multi-instance: без него события (комнаты, disconnectSockets, онлайн)
// расходятся только внутри одного процесса. Основной Redis-клиент при этом
// может быть здоров (сессии, rate-limit), поэтому /ready проверяет adapter
// ОТДЕЛЬНО: при REDIS_REQUIRED=true провал инициализации adapter — 503.
//
// Три состояния:
//   null — adapter не настраивался (Redis выключен) → 'disabled';
//   true — инициализация прошла → 'ok';
//   false — инициализация провалилась → 'down'.
// Отслеживается именно результат инициализации на старте: adapter не делает
// собственных переподключений — каналы живут на клиентах Redis-менеджера,
// чьё состояние /ready уже показывает через redis.isAvailable.

let adapterReady = null;

module.exports = {
    setReady(value) { adapterReady = value === true; },
    isReady() { return adapterReady; },
    // Тест-хук: вернуть «adapter не настраивался» (null) — кейс аудита 5,
    // P2: при socketio.redisRequired=true это НЕ готовность (503).
    _resetForTest() { adapterReady = null; }
};
