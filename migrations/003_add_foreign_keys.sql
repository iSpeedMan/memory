-- Внешние ключи «живых» ссылок на users: удаление аккаунта каскадно чистит
-- его очки категорий, инвентарь, квесты, дружбы и личные сообщения.
-- Исторические таблицы (rating_history, game_history, user_card_stats)
-- сознательно без FK: история матчей должна переживать удаление аккаунта.
-- Внимание к синтаксису MariaDB: IF NOT EXISTS ставится ПОСЛЕ ключевого
-- слова FOREIGN KEY (после CONSTRAINT — ошибка разбора).
ALTER TABLE leaderboard
    ADD CONSTRAINT fk_leaderboard_user
    FOREIGN KEY IF NOT EXISTS (user_id) REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE user_quests
    ADD CONSTRAINT fk_user_quests_user
    FOREIGN KEY IF NOT EXISTS (user_id) REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE user_inventory
    ADD CONSTRAINT fk_user_inventory_user
    FOREIGN KEY IF NOT EXISTS (user_id) REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE friends
    ADD CONSTRAINT fk_friends_requester
    FOREIGN KEY IF NOT EXISTS (requester_id) REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE friends
    ADD CONSTRAINT fk_friends_addressee
    FOREIGN KEY IF NOT EXISTS (addressee_id) REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE direct_messages
    ADD CONSTRAINT fk_dm_sender
    FOREIGN KEY IF NOT EXISTS (sender_id) REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE direct_messages
    ADD CONSTRAINT fk_dm_receiver
    FOREIGN KEY IF NOT EXISTS (receiver_id) REFERENCES users(id) ON DELETE CASCADE;
