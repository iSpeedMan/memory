// Чистая механика «Сапёра-дуэли» (Minesweeper Flags) — без сокетов и комнаты,
// только доска. Используется игровым модулем (games/mines/index.js) и ботом
// (games/mines/bot.js). Контракт оболочки — docs/GAME_MODULE.md.
//
// Правила дуэли: общее поле с минами, ходы по очереди. Вскрыл число — ход
// переходит сопернику; вскрыл мину — забирает её себе (score +1) и ходит снова.
// Партия заканчивается, когда все мины захвачены; у кого больше — тот победил,
// поровну — ничья. Смысл: числа-подсказки у обеих сторон общие, побеждает та
// дедукция, которая быстрее вычисляет позиции мин.
'use strict';

const crypto = require('crypto');

// Сетки и количество мин на них (единственный источник истины для модуля).
// Плотность ~15–17% — классический баланс: deductions доступны, но не даром.
const MINES_PER_GRID = { 8: 10, 10: 16, 12: 24 };
const VALID_GRID_SIZES = [8, 10, 12];

function mineCountFor(gridSize) {
    return MINES_PER_GRID[gridSize] || MINES_PER_GRID[8];
}

function shuffleArray(arr) {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) {
        const j = crypto.randomInt(0, i + 1);
        [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
}

// Соседи клетки i (8-связность) на квадратном поле cols×cols
function neighborsOf(i, cols) {
    const r = Math.floor(i / cols);
    const c = i % cols;
    const out = [];
    for (let dr = -1; dr <= 1; dr++) {
        for (let dc = -1; dc <= 1; dc++) {
            if (dr === 0 && dc === 0) continue;
            const nr = r + dr, nc = c + dc;
            if (nr >= 0 && nr < cols && nc >= 0 && nc < cols) out.push(nr * cols + nc);
        }
    }
    return out;
}

// Раскладка мин: layout[i] = -1 (мина) или число соседних мин (0..8).
// Формат совпадает с «колодой» памяти: секрет партии лежит в room.deck
// и никогда не попадает в cleanRoomData/spectatorState.
function generateLayout(cols, mines) {
    const cells = cols * cols;
    const layout = new Array(cells).fill(0);
    shuffleArray([...Array(cells).keys()]).slice(0, mines).forEach(i => { layout[i] = -1; });
    for (let i = 0; i < cells; i++) {
        if (layout[i] === -1) continue;
        layout[i] = neighborsOf(i, cols).filter(n => layout[n] === -1).length;
    }
    return layout;
}

// Вскрытие безопасной клетки с флудом для нулей (классика). Возвращает
// список открытых клеток [{ index, value }]; value мины = -1 (модуль сам
// решает, что с ней делать — в дуэли мина захватывается, а не взрывается).
function openCell(layout, revealed, index, cols) {
    if (layout[index] === -1) return [{ index, value: -1 }];
    const opened = [];
    const stack = [index];
    while (stack.length) {
        const i = stack.pop();
        if (revealed[i]) continue;
        revealed[i] = true;
        opened.push({ index: i, value: layout[i] });
        if (layout[i] === 0) {
            neighborsOf(i, cols).forEach(n => {
                if (!revealed[n] && layout[n] !== -1) stack.push(n);
            });
        }
    }
    return opened;
}

// Дедукция по открытым числам: определённые мины и определённо безопасные
// клетки. Правило: у открытой клетки с числом v осталось притянуть
// (v − открытые соседние мины) мин на (скрытых соседях) клетках.
// Плюс глобальные инварианты конца игры (осталось ровно hidden мин и т.п.).
function deduce(layout, revealed, cols) {
    const certainMines = new Set();
    const certainSafe = new Set();
    const hidden = [];
    for (let i = 0; i < layout.length; i++) {
        if (!revealed[i]) hidden.push(i);
    }
    for (let i = 0; i < layout.length; i++) {
        if (!revealed[i] || layout[i] <= 0) continue;
        const nb = neighborsOf(i, cols);
        const hiddenNb = nb.filter(n => !revealed[n]);
        if (!hiddenNb.length) continue;
        const mineNb = nb.filter(n => revealed[n] && layout[n] === -1).length;
        const remaining = layout[i] - mineNb;
        if (remaining === hiddenNb.length) hiddenNb.forEach(h => certainMines.add(h));
        else if (remaining === 0) hiddenNb.forEach(h => certainSafe.add(h));
    }
    const totalMines = layout.reduce((s, v) => s + (v === -1 ? 1 : 0), 0);
    const foundMines = layout.reduce((s, v, i) => s + (v === -1 && revealed[i] ? 1 : 0), 0);
    const remainMines = totalMines - foundMines;
    if (hidden.length > 0 && remainMines === hidden.length) hidden.forEach(h => certainMines.add(h));
    else if (hidden.length > 0 && remainMines === 0) hidden.forEach(h => certainSafe.add(h));
    return { certainMines: [...certainMines], certainSafe: [...certainSafe], hidden, remainMines };
}

// Оценка вероятности мины для скрытой клетки: min по соседям-числам отношения
// «остаток мин / скрытых соседей»; клетки вне фронта — базовая оценка
// remainMines / hidden. Дёшево и достаточно для ранжирования ходов бота.
function mineProbabilities(layout, revealed, cols, deduction) {
    const { hidden, remainMines } = deduction;
    const base = hidden.length > 0 ? remainMines / hidden.length : 0;
    const prob = new Map(hidden.map(i => [i, base]));
    for (let i = 0; i < layout.length; i++) {
        if (!revealed[i] || layout[i] <= 0) continue;
        const nb = neighborsOf(i, cols);
        const hiddenNb = nb.filter(n => !revealed[n]);
        if (!hiddenNb.length) continue;
        const mineNb = nb.filter(n => revealed[n] && layout[n] === -1).length;
        const p = (layout[i] - mineNb) / hiddenNb.length;
        hiddenNb.forEach(h => {
            if (p < prob.get(h)) prob.set(h, p);
        });
    }
    return prob;
}

function pickRandom(arr) {
    return arr[Math.floor(Math.random() * arr.length)];
}

// Выбор клетки ботом по сложности. Возвращает index или null (ходов нет).
// easy   — почти случайный блуждающий клик, иногда видит «очевидные» мины;
// medium — чаще пользуется дедукцией, предпочитает безопасную разведку;
// hard   — дедукция всегда, иначе разведка по минимальной вероятности;
// grandmaster — как hard, но разведка тоже по вероятностям (минимум мины).
function chooseBotCell(layout, revealed, cols, difficulty) {
    const d = deduce(layout, revealed, cols);
    if (!d.hidden.length) return null;
    const chance = { easy: 0.3, medium: 0.75, hard: 1, grandmaster: 1 }[difficulty] ?? 0.75;
    if (d.certainMines.length && Math.random() <= chance) return pickRandom(d.certainMines);
    const safeChance = difficulty === 'easy' ? 0.3 : (difficulty === 'medium' ? 0.75 : 1);
    if (d.certainSafe.length && Math.random() <= safeChance) return pickRandom(d.certainSafe);
    if (difficulty === 'hard' || difficulty === 'grandmaster') {
        const prob = mineProbabilities(layout, revealed, cols, d);
        return [...prob.entries()].reduce((best, [idx, p]) => (p < prob.get(best) ? idx : best), d.hidden[0]);
    }
    return pickRandom(d.hidden);
}

module.exports = {
    MINES_PER_GRID,
    VALID_GRID_SIZES,
    mineCountFor,
    neighborsOf,
    generateLayout,
    openCell,
    deduce,
    mineProbabilities,
    chooseBotCell,
};
