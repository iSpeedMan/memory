// games/mines.js — клиентский модуль «Сапёра-дуэли» (контракт docs/GAME_MODULE.md §7).
// Загружается ПОСЛЕ game.js (shell): использует его safeOn/domCache/showScoreFloat.
// Регистрируется в window.GameClientModules; shell маршрутизирует хуки по
// gameType комнаты. Доска — сетка клеток в .board-wrapper (рядом с #board).
(function () {
    'use strict';

    // Цвета чисел — палитра линий метро (1–8): красная, голубая, зелёная,
    // фиолетовая, коричневая, оранжевая, жёлтая, салатовая
    const NUM_COLORS = {
        1: '#e53935', 2: '#1e88e5', 3: '#43a047', 4: '#8e24aa',
        5: '#6d4c41', 6: '#fb8c00', 7: '#fdd835', 8: '#00897b'
    };
    const DEFAULT_MINE_SYMBOL = '💣';
    const HINT_SHOW_MS = 2500;

    let minesBoard = null;
    let cellEls = [];
    let cols = 8;
    let mineCount = 10;
    let currentRoom = null;
    let _hintCosts = { ms_safe: 25, ms_mine: 45, extra_turn: 40 };
    let _hintLimit = 3;
    let _hintButtonsBuilt = false;
    let _hintUsedCount = 0;
    let _extraTurnActive = false;
    let _hintTimer = null;

    function safeOn(ev, fn) {
        if (typeof window.safeOn === 'function') window.safeOn(ev, fn);
        else if (window.socket) window.socket.on(ev, fn);
    }

    // ─── доска ────────────────────────────────────────────────────────────────

    function ensureBoard() {
        if (minesBoard) return minesBoard;
        const wrapper = document.querySelector('.board-wrapper');
        minesBoard = document.createElement('div');
        minesBoard.id = 'minesBoard';
        minesBoard.className = 'metro-board mines-board hidden';
        minesBoard.setAttribute('role', 'grid');
        if (wrapper) wrapper.appendChild(minesBoard);
        return minesBoard;
    }

    function buildBoard(gridSize) {
        cols = gridSize || 8;
        const b = ensureBoard();
        // Доска памяти прячется: активен модуль сапёра
        const memBoard = document.getElementById('board');
        if (memBoard) memBoard.classList.add('hidden');
        b.style.gridTemplateColumns = `repeat(${cols}, 1fr)`;
        b.style.gridTemplateRows = `repeat(${cols}, 1fr)`;
        b.innerHTML = '';
        cellEls = [];
        for (let i = 0; i < cols * cols; i++) {
            const cell = document.createElement('button');
            cell.type = 'button';
            cell.className = 'ms-cell';
            cell.dataset.index = i;
            cell.setAttribute('aria-label', `cell ${i + 1}`);
            cell.addEventListener('click', () => {
                if (cell.classList.contains('ms-open') || cell.classList.contains('ms-mine')) return;
                if (window.socket) window.socket.emit('msClick', { index: i });
            });
            b.appendChild(cell);
            cellEls.push(cell);
        }
        b.classList.remove('hidden');
    }

    function playerOf(playerId) {
        return (currentRoom && currentRoom.players || []).find(p => String(p.id) === String(playerId)) || null;
    }

    function symbolOf(playerId) {
        const p = playerOf(playerId);
        return (p && p.mineSymbol) || DEFAULT_MINE_SYMBOL;
    }

    function colorOf(playerId) {
        const p = playerOf(playerId);
        return (p && p.matchColor) || '#1ba1e2';
    }

    function markOpen(index, value) {
        const cell = cellEls[index];
        if (!cell) return;
        cell.classList.add('ms-open');
        cell.disabled = true;
        if (value > 0) {
            cell.textContent = String(value);
            cell.style.setProperty('--ms-num-color', NUM_COLORS[value] || '#ffffff');
        }
    }

    function markMine(index, ownerId) {
        const cell = cellEls[index];
        if (!cell) return;
        cell.classList.add('ms-mine');
        cell.disabled = true;
        cell.textContent = symbolOf(ownerId);
        cell.style.setProperty('--ms-owner-color', colorOf(ownerId));
    }

    // Счёт обновляем прямым DOM-lookup: domCache живёт в скоупе бандла,
    // отдельный файл (dev-режим) его не видит
    function updateScores(players) {
        if (!Array.isArray(players)) return;
        players.forEach(p => {
            const key = String(p.id);
            [['p1Display', 'p1Score'], ['p2Display', 'p2Score']].forEach(pair => {
                const disp = document.getElementById(pair[0]);
                if (!disp || String(disp.dataset.playerId) !== key) return;
                const el = document.getElementById(pair[1]);
                if (el) el.textContent = p.score;
            });
        });
    }

    function applyState(data) {
        (data.msOpen || []).forEach(c => {
            if (c.value === -1) markMine(c.index, (data.msOwners || {})[c.index]);
            else markOpen(c.index, c.value);
        });
        Object.entries(data.msOwners || {}).forEach(([idx, owner]) => markMine(Number(idx), owner));
    }

    // ─── подсказки сапёра (свои кнопки в общей панели) ────────────────────────

    function setupHintButtons() {
        const wrap = document.getElementById('hintBtnsWrap');
        if (!wrap) return;
        // Кнопки памяти прячутся (у сапёра свои типы; extra_turn общий)
        const memOne = document.getElementById('hintRevealOneBtn');
        const memPair = document.getElementById('hintRevealPairBtn');
        const memOneCost = document.getElementById('hintCost_reveal_one');
        const memPairCost = document.getElementById('hintCost_reveal_pair');
        if (memOne) memOne.classList.add('hidden');
        if (memPair) memPair.classList.add('hidden');
        if (memOneCost) memOneCost.classList.add('hidden');
        if (memPairCost) memPairCost.classList.add('hidden');

        if (!_hintButtonsBuilt) {
            _hintButtonsBuilt = true;
            const col = document.createElement('div');
            col.className = 'hint-btn-col';
            col.id = 'minesHintCol';
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.id = 'hintMsSafeBtn';
            btn.className = 'metro-btn hint-btn';
            btn.title = window.t ? window.t('mines_hint_safe') : 'Safe cell';
            btn.textContent = '🛡️';
            btn.addEventListener('click', () => sendHint('ms_safe'));
            const cost = document.createElement('span');
            cost.className = 'hint-cost-label';
            cost.id = 'hintCost_ms_safe';
            col.appendChild(btn);
            col.appendChild(cost);
            wrap.insertBefore(col, wrap.querySelector('.hint-btn-col:nth-child(3)') || null);

            const col2 = document.createElement('div');
            col2.className = 'hint-btn-col';
            col2.id = 'minesHintCol2';
            const btn2 = document.createElement('button');
            btn2.type = 'button';
            btn2.id = 'hintMsMineBtn';
            btn2.className = 'metro-btn hint-btn';
            btn2.title = window.t ? window.t('mines_hint_mine') : 'Point a mine';
            btn2.textContent = '🎯';
            btn2.addEventListener('click', () => sendHint('ms_mine'));
            const cost2 = document.createElement('span');
            cost2.className = 'hint-cost-label';
            cost2.id = 'hintCost_ms_mine';
            col2.appendChild(btn2);
            col2.appendChild(cost2);
            wrap.insertBefore(col2, wrap.querySelector('.hint-btn-col:nth-child(4)') || null);
        }
        const col1 = document.getElementById('minesHintCol');
        const col2b = document.getElementById('minesHintCol2');
        if (col1) col1.classList.remove('hidden');
        if (col2b) col2b.classList.remove('hidden');
        updateCostLabels();
    }

    function teardownHintButtons() {
        const col1 = document.getElementById('minesHintCol');
        const col2 = document.getElementById('minesHintCol2');
        if (col1) col1.classList.add('hidden');
        if (col2) col2.classList.add('hidden');
        // Кнопки памяти возвращаются (возврат к «Памяти» из другой игры)
        const memOne = document.getElementById('hintRevealOneBtn');
        const memPair = document.getElementById('hintRevealPairBtn');
        const memOneCost = document.getElementById('hintCost_reveal_one');
        const memPairCost = document.getElementById('hintCost_reveal_pair');
        if (memOne) memOne.classList.remove('hidden');
        if (memPair) memPair.classList.remove('hidden');
        if (memOneCost) memOneCost.classList.remove('hidden');
        if (memPairCost) memPairCost.classList.remove('hidden');
    }

    function updateCostLabels() {
        const s = document.getElementById('hintCost_ms_safe');
        const m = document.getElementById('hintCost_ms_mine');
        if (s) s.textContent = '🪙 ' + (_hintCosts.ms_safe || 0);
        if (m) m.textContent = '🪙 ' + (_hintCosts.ms_mine || 0);
    }

    function sendHint(type) {
        if (_hintUsedCount >= _hintLimit) {
            if (typeof window.showToast === 'function') window.showToast(window.t ? window.t('hint_limit_reached') : 'Hint limit reached!');
            return;
        }
        if ((window._myCoins || 0) < _hintCosts[type]) {
            if (typeof window.showToast === 'function') window.showToast(window.t ? window.t('hint_not_enough_coins') : 'Not enough Memcoin!');
            return;
        }
        window.socket.emit('useHint', { type });
    }

    // Подсказка — приватная информация: подсветка только у запросившего
    safeOn('hintReveal', (data) => {
        if (!data || !data.type) return;
        // Лимит общий с памятью (hint_limit), считаем все типы
        _hintUsedCount++;
        if (data.type === 'extra_turn') {
            _extraTurnActive = true;
            return; // тост/кнопку показывает модуль памяти (общий тип)
        }
        if (data.type !== 'ms_safe' && data.type !== 'ms_mine') return;
        (data.cells || []).forEach(c => {
            const cell = cellEls[c.index];
            if (!cell) return;
            cell.classList.add('ms-hint');
            cell.classList.add(data.type === 'ms_mine' ? 'ms-hint-mine' : 'ms-hint-safe');
            clearTimeout(_hintTimer);
            _hintTimer = setTimeout(() => {
                cellEls.forEach(cl => cl.classList.remove('ms-hint', 'ms-hint-safe', 'ms-hint-mine'));
            }, HINT_SHOW_MS);
        });
    });

    // ─── игровые события ───────────────────────────────────────────────────────

    safeOn('msRevealed', (data) => {
        if (!data || !Array.isArray(data.cells)) return;
        window.playSnd && window.playSnd('card-flip');
        data.cells.forEach(c => markOpen(c.index, c.value));
    });

    safeOn('msCaptured', (data) => {
        if (!data || typeof data.index !== 'number') return;
        window.playSnd && window.playSnd('match');
        window.deviceVibrate && window.deviceVibrate(30);
        markMine(data.index, data.ownerId);
        updateScores(data.players);
        // Всплывающие очки у захватившего (как совпадение пары у памяти)
        if (typeof window.showScoreFloat === 'function' && String(data.ownerId) === String(window.currentUserId)) {
            window.showScoreFloat(data.ownerId, 1, false);
        }
    });

    safeOn('extraTurnUsed', () => {
        _extraTurnActive = false;
    });

    // ─── контракт shell ↔ клиент игры (§7) ────────────────────────────────────

    function setCategoryLabel() {
        const catDisp = document.getElementById('gameCategoryDisp');
        if (catDisp) catDisp.textContent = window.t ? window.t('game_type_mines') : '🧨 Сапёр';
    }

    window.GameClientModules = window.GameClientModules || {};
    window.GameClientModules.mines = {
        type: 'mines',
        // Игровая часть старта: доска сапёра вместо доски памяти
        start(data) {
            currentRoom = data.room;
            cols = data.room.gridSize || 8;
            mineCount = data.room.totalPairs || 10;
            if (data.hintSettings) {
                _hintCosts.ms_safe = data.hintSettings.hint_cost_ms_safe ?? _hintCosts.ms_safe;
                _hintCosts.ms_mine = data.hintSettings.hint_cost_ms_mine ?? _hintCosts.ms_mine;
                _hintCosts.extra_turn = data.hintSettings.hint_cost_extra_turn ?? _hintCosts.extra_turn;
                if (Number.isFinite(data.hintSettings.hint_limit) && data.hintSettings.hint_limit > 0) {
                    _hintLimit = data.hintSettings.hint_limit;
                }
            }
            _hintUsedCount = 0;
            _extraTurnActive = false;
            setCategoryLabel();
            buildBoard(cols);
            setupHintButtons();
        },
        spectate(data) {
            currentRoom = data.room;
            setCategoryLabel();
            buildBoard(data.room.gridSize || 8);
            // Зритель не подсказывает: панель подсказок целиком спрятана
            teardownHintButtons();
            const wrap = document.getElementById('hintBtnsWrap');
            if (wrap) wrap.classList.add('hidden');
            applyState(data);
        },
        rejoin(data) {
            applyState(data);
        },
        initTurnState(room) {
            currentRoom = room;
            mineCount = room.totalPairs || mineCount;
        },
        resetTurnUi() {
            // Финал партии: доска остаётся видимой под модалкой итогов
            // (как у памяти), сбрасывать нечего
        },
        // Демонтаж своего UI при смене игры (контракт §7): доска и кнопки
        demolish() {
            if (minesBoard) minesBoard.classList.add('hidden');
            const memBoard = document.getElementById('board');
            if (memBoard) memBoard.classList.remove('hidden');
            teardownHintButtons();
        },
        gameOverExtras(data, p1, p2) {
            const total = mineCount;
            const myId = String(window.currentUserId);
            const me = (p1 && String(p1.id) === myId) ? p1 : p2;
            const score = me ? me.score : 0;
            const label = window.t ? window.t('mines_captured') : 'Mines';
            return `<div class="game-over-extra">${label}: ${score}/${total}</div>`;
        }
    };
})();
