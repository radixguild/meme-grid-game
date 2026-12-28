-- Coin rewards are sent by hand. 'claimed' only records that the player asked;
-- 'distributed' plus tx_id records that the operator sent the coins.
ALTER TABLE reward_history ADD COLUMN tx_id TEXT;
ALTER TABLE reward_history ADD COLUMN sent_at INTEGER;
