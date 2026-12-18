const express = require('express');
const router = express.Router();
const { hit } = require('../utils/rateStore');

// Сбор клиентских ошибок (window.onerror / unhandledrejection).
// Всегда отвечаем 200 { ok: true }: отчёт об ошибках не должен
// порождать новые ошибки на клиенте (цикл «ошибка → отчёт → ошибка»).
router.post('/', async (req, res) => {
    const userId = req.session && req.session.userId;
    const key = userId ? 'u' + userId : 'ip' + (req.ip || '?');
    // 10 отчётов в минуту с одного пользователя/IP — всплески багов не замусорят лог
    if (!(await hit('clientlog', key, 60000, 10))) return res.json({ ok: true });

    const b = req.body || {};
    const msg   = String(b.msg || '').substring(0, 300);
    const src   = String(b.src || '').substring(0, 200);
    const line  = parseInt(b.line, 10) || 0;
    const stack = String(b.stack || '').substring(0, 1000).replace(/\s+/g, ' ');
    const ua    = String(req.headers['user-agent'] || '').substring(0, 150);
    const who   = (req.session && req.session.username) ? req.session.username : 'guest';
    if (!msg && !stack) return res.json({ ok: true });

    // Пишем напрямую в stderr: в dev-режиме pino-pretty transport ведёт все
    // уровни в stdout (local1), а stderr (local2 → memory-error.log) подходит
    // только прямым записям. Так [client]-ошибки гарантированно в error.log.
    const parts = [
        `[client] ${new Date().toISOString()} user=${who}`,
        `msg=${msg}`
    ];
    if (src) parts.push(`src=${src}:${line}`);
    if (stack) parts.push(`stack=${stack}`);
    parts.push(`ua=${ua}`);
    try { process.stderr.write(parts.join(' ') + '\n'); } catch (_) {}
    res.json({ ok: true });
});

module.exports = router;
