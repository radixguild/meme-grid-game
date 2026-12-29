-- Levels 3 to 10 moved to 15k, 30k, 50k, 75k, 125k, 200k, 300k, 500k XP
-- (game/levels.ts). `players.level` is a stored copy that is only rewritten when
-- XP is credited, so recompute it once here; otherwise a player would read the
-- old level until their next roll. XP is not changed, and rolls already paid
-- for a level are not taken back.
--
-- As in migration 012, this CASE copies the thresholds for a one-time
-- correction only. The live source is game/levels.ts.
UPDATE players SET level = CASE
  WHEN xp >= 500000 THEN 10
  WHEN xp >= 300000 THEN 9
  WHEN xp >= 200000 THEN 8
  WHEN xp >= 125000 THEN 7
  WHEN xp >= 75000  THEN 6
  WHEN xp >= 50000  THEN 5
  WHEN xp >= 30000  THEN 4
  WHEN xp >= 15000  THEN 3
  WHEN xp >= 2000   THEN 2
  ELSE 1
END;
