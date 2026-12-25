-- Пер-игровые рейтинги (docs/GAME_MODULE.md): Elo ведётся на каждую игру
-- отдельно. «Память» сохраняет историческое хранение в колонках users.rating*
-- (нулевые изменения поведения), остальные игры — строки user_game_ratings.
-- Общий рейтинг для глобального отображения (бейдж лиги, топ) — вычисляемая
-- величина: средневзвешенное по числу матчей значение пер-игровых рейтингов.
-- Миграция идемпотентна (IF NOT EXISTS, MariaDB >= 10.2).
CREATE TABLE IF NOT EXISTS user_game_ratings (
    user_id INT NOT NULL,
    game_type VARCHAR(32) NOT NULL,
    rating INT DEFAULT 1500,
    rating_games INT DEFAULT 0,
    rating_win_streak INT DEFAULT 0,
    rating_loss_streak INT DEFAULT 0,
    peak_rating INT DEFAULT 1500,
    updated_at BIGINT NULL,
    PRIMARY KEY (user_id, game_type),
    INDEX idx_ugr_game (game_type, rating DESC)
);

-- Тип игры в истории дельт Elo: NULL = «Память» (исторические записи),
-- иначе game_type модуля. Страница истории рейтинга фильтрует по нему.
ALTER TABLE rating_history ADD COLUMN IF NOT EXISTS game_type VARCHAR(32) NULL;
ALTER TABLE rating_history ADD INDEX IF NOT EXISTS idx_rating_history_type (game_type);
