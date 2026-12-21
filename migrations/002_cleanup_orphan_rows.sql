-- Разовая чистка «осиротевших» строк перед вводом внешних ключей (миграция 003):
-- ссылки на пользователей, которых уже нет. На живой базе при внедрении
-- сирот не было (проверено запросами) — операторы оставлены как страховка
-- для восстановленных из старых бэкапов копий.
DELETE FROM leaderboard WHERE user_id IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id = leaderboard.user_id);
DELETE FROM user_quests
   WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id = user_quests.user_id);
DELETE FROM user_inventory
   WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id = user_inventory.user_id);
DELETE FROM friends
   WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id = friends.requester_id);
DELETE FROM friends
   WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id = friends.addressee_id);
DELETE FROM direct_messages
   WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id = direct_messages.sender_id);
DELETE FROM direct_messages
   WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id = direct_messages.receiver_id);
