const express = require('express');
const hintSettings = require('../services/hintSettings');
const router = express.Router();

// Нейтральное пространство публичных игровых настроек (не /api/admin/*):
// политика проекта — админ-префикс не содержит открытых GET, чтобы сканеры
// не перечисляли «живые» админ-эндпоинты без роли. Клиент (hints.js,
// lobby-suggest.js) читает расценки подсказок без авторизации — данные
// публичные по дизайну (лимит и цены подсказок).

router.get('/hint-settings', (req, res) => {
    res.json(hintSettings.get());
});

module.exports = router;
