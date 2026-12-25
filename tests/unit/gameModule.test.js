'use strict';

// Контракт игровых модулей (docs/GAME_MODULE.md §2): реестр с fallback на
// memory, конфигурация комнаты как прерогатива модуля, осколки состояний
// зрителя/ребджойна без секрета партии (deck не утекает — инвариант 7).

require('../../games'); // регистрация модулей

const registry = require('../../services/gameRegistry');
const memory = require('../../games/memory');

describe('gameRegistry', () => {
    test('неизвестный gameType падает в memory (комнаты до внедрения gameType)', () => {
        expect(registry.get(undefined).type).toBe('memory');
        expect(registry.get('no_such_game').type).toBe('memory');
    });

    test('зарегистрированный тип возвращается как есть; types() перечисляет', () => {
        expect(registry.get('memory')).toBe(memory);
        expect(registry.types()).toContain('memory');
    });
});

describe('memory: конфигурация комнаты (контракт §2)', () => {
    test('parseConfig клампит сетку и нормализует категорию', () => {
        const cfg = memory.parseConfig({ gridSize: 99, category: ' animals ' });
        expect(cfg.gridSize).toBe(6);
        expect(cfg.category).toBe('animals');
        expect(cfg.totalPairs).toBe(18);
        expect(memory.parseConfig({ gridSize: 8 }).gridSize).toBe(8);
        expect(memory.parseConfig({}).gridSize).toBe(6);
    });

    test('clampDifficulty допускает только известные сложности', () => {
        expect(memory.clampDifficulty('grandmaster')).toBe('grandmaster');
        expect(memory.clampDifficulty('nightmare')).toBe('medium');
        expect(memory.clampDifficulty(undefined)).toBe('medium');
    });

    test('buildFields: ожидающая комната без колоды, играющая — с колодой нужного объёма', () => {
        const waiting = memory.buildFields(6, 18, false);
        expect(waiting.deck).toEqual([]);
        expect(waiting.cardStats).toHaveLength(36);
        expect(waiting.hintsState).toEqual({});
        const playing = memory.buildFields(4, 8, true);
        // 8 пар × 2 карты = 16
        expect(playing.deck).toHaveLength(16);
        // Пары: каждое значение встречается ровно дважды
        const counts = {};
        playing.deck.forEach(v => { counts[v] = (counts[v] || 0) + 1; });
        expect(counts).toEqual({ 1: 2, 2: 2, 3: 2, 4: 2, 5: 2, 6: 2, 7: 2, 8: 2 });
    });

    test('dealDeck отдаёт перемешанную колоду из пар', () => {
        const deck = memory.dealDeck(18);
        expect(deck).toHaveLength(36);
        const counts = {};
        deck.forEach(v => { counts[v] = (counts[v] || 0) + 1; });
        Object.values(counts).forEach(c => expect(c).toBe(2));
    });
});

describe('memory: осколки состояний без секрета партии (инвариант 7)', () => {
    const room = {
        deck: [1, 2, 1, 2],
        matchedCards: { 0: { value: 1, color: '#fff' } },
        cardStats: [3, 1, 0, 0],
        openedCards: [1]
    };

    test('spectatorState: видны собранные/открытые карты, deck не входит', () => {
        const spec = memory.spectatorState(room);
        expect(spec.matchedCards).toBe(room.matchedCards);
        expect(spec.cardStats).toBe(room.cardStats);
        expect(spec.openedCards).toEqual([{ index: 1, value: 2, stats: 1 }]);
        expect(JSON.stringify(spec)).not.toContain('"deck"');
    });

    test('rejoinState: та же видимость без stats, deck не входит', () => {
        const rej = memory.rejoinState(room);
        expect(rej.matchedCards).toBe(room.matchedCards);
        expect(rej.openedCards).toEqual([{ index: 1, value: 2 }]);
        expect(rej.cardStats).toBe(room.cardStats);
        expect(JSON.stringify(rej)).not.toContain('"deck"');
    });
});
