-- Transactional outbox (аудит 3, P2-4): побочные эффекты финиша матча —
-- прогресс квестов и проверки достижений — публикуются событием в этой
-- таблице В ТОЙ ЖЕ транзакции, что и запись матча. Фоновый воркер
-- (services/outboxService) дочитывает строки и доводит эффекты до конца,
-- поэтому сбой БД сразу после коммита матча больше не теряет квесты.
-- Миграция идемпотентна (IF NOT EXISTS) — правило для всех новых миграций.
CREATE TABLE IF NOT EXISTS event_outbox (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    type VARCHAR(32) NOT NULL,
    payload TEXT NOT NULL,
    quests_done TINYINT NOT NULL DEFAULT 0,
    ach_done TINYINT NOT NULL DEFAULT 0,
    attempts INT NOT NULL DEFAULT 0,
    locked_until BIGINT NULL,
    last_error VARCHAR(255) NULL,
    created_at BIGINT NOT NULL,
    processed_at BIGINT NULL,
    INDEX idx_outbox_pending (processed_at, id)
)
