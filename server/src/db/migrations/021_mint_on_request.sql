-- Collectibles reach a wallet only when the player asks (POST /api/nfts/:address/mint),
-- and only two kinds can: first_grid and ten_grids (game/nfts.ts WALLET_COLLECTIBLE_KEYS).
--
-- 1. The queue gets a 'skipped' status and a requested_at time. SQLite cannot
--    change a CHECK in place, so the table is rebuilt. No table references it.
-- 2. Every mint still waiting was queued by an unlock, not by a request, so it
--    is marked 'skipped' (not 'failed'): nothing is sent that nobody asked for.
--    A skipped first_grid or ten_grids row is queued again when its player asks.
--    Rows already 'minted', and a row 'minting' at the moment this runs, are
--    left as they are.
CREATE TABLE nft_mint_queue_021 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nft_unlock_id INTEGER NOT NULL REFERENCES nft_unlocks(id),
  radix_address TEXT NOT NULL,
  nft_key TEXT NOT NULL,
  nft_name TEXT NOT NULL,
  rarity TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','minting','minted','failed','skipped')),
  tx_hash TEXT,
  attempts INTEGER DEFAULT 0,
  last_error TEXT,
  created_at INTEGER DEFAULT (strftime('%s','now')),
  minted_at INTEGER,
  requested_at INTEGER
);

INSERT INTO nft_mint_queue_021
  (id, nft_unlock_id, radix_address, nft_key, nft_name, rarity, status, tx_hash, attempts, last_error, created_at, minted_at)
SELECT id, nft_unlock_id, radix_address, nft_key, nft_name, rarity, status, tx_hash, attempts, last_error, created_at, minted_at
  FROM nft_mint_queue;

DROP TABLE nft_mint_queue;
ALTER TABLE nft_mint_queue_021 RENAME TO nft_mint_queue;

CREATE INDEX IF NOT EXISTS idx_nft_mint_queue_status ON nft_mint_queue(status);
CREATE INDEX IF NOT EXISTS idx_nft_mint_queue_address ON nft_mint_queue(radix_address);

UPDATE nft_mint_queue
   SET status = 'skipped'
 WHERE status IN ('pending', 'failed');
