-- Тип игры в истории матчей — шов смены игры (docs/GAME_MODULE.md, Фаза 2).
-- game_history долгое время хранил только партии «Памяти»; колонка фиксирует,
-- какой модуль сыграл матч, чтобы PvP-статистика (win/loss, личные встречи)
-- не смешивала соревновательные партии с кооперативными режимами других игр.
-- NULL = исторические записи «Памяти» (до внедрения gameType) — чтения
-- трактуют NULL как 'memory'. Миграция идемпотентна (IF NOT EXISTS,
-- MariaDB >= 10.2) — правило для всех новых миграций; для свежих установок
-- ту же колонку создаёт базовая схема db.js (образец — миграция 006).
ALTER TABLE game_history ADD COLUMN IF NOT EXISTS game_type VARCHAR(32) NULL;
ALTER TABLE game_history ADD INDEX IF NOT EXISTS idx_game_history_type (game_type);
