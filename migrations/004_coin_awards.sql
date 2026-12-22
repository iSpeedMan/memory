-- Журнал начислений монет (этап 2.3, идемпотентность наград).
-- Каждое начисление по событию с рефом фиксируется строкой здесь; пара
-- UNIQUE(user_id, ref) + INSERT IGNORE в coinsService гарантирует, что
-- повторная проводка того же события (retry, повторный вызов) не задвоит
-- монеты. Реф награды за матч — 'game_<id игры>' из game_history.
-- Ссылка на users каскадная: журнал не переживает удалённые аккаунты.
-- Идемпотентность: CREATE TABLE IF NOT EXISTS — повтор частично применённой
-- миграции безопасен.
CREATE TABLE IF NOT EXISTS coin_awards (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    ref VARCHAR(64) NOT NULL,
    amount INT NOT NULL,
    reason VARCHAR(32) NULL,
    created_at BIGINT NOT NULL,
    UNIQUE KEY uq_coin_award (user_id, ref),
    INDEX idx_coin_awards_user (user_id, created_at),
    CONSTRAINT fk_coin_awards_user FOREIGN KEY (user_id)
        REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB;
