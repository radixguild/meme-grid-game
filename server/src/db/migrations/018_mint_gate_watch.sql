-- ═══ Mint-gate watcher (NFT_MINT_WATCH, services/mint-gate-watch.ts) ═══
-- The watcher pages the mint gate's committed transactions from the Gateway and
-- flags every GateMintEvent this server did not make, plus queue rows the gate
-- refused because their local id was already minted (docs/MINT-GATE.md,
-- "Thief mints go unnoticed" / "Thief pre-claims future ids").

-- One row per watched gate component: how far it has read.
CREATE TABLE IF NOT EXISTS mint_gate_watch_state (
  gate TEXT PRIMARY KEY,
  last_state_version INTEGER NOT NULL DEFAULT 0,  -- highest ledger state version fully checked
  last_run_at INTEGER,                            -- unix seconds of the last run, ok or not
  last_ok_at INTEGER,                             -- unix seconds of the last run that finished
  last_error TEXT                                 -- NULL after a run that finished
);

-- One row per finding. Never deleted by code: an operator reads and clears them.
CREATE TABLE IF NOT EXISTS mint_gate_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  gate TEXT NOT NULL,
  -- unknown_mint:      a GateMintEvent whose intent hash this server never submitted
  -- unrecorded_mint:   the server submitted it (transactions table) but no queue row holds
  --                    it as tx_hash (e.g. the commit wait timed out); not a theft signal
  -- preclaimed_row:    a queue row whose local id an unknown mint already took, or that
  --                    the gate refused with "local id already minted"
  kind TEXT NOT NULL CHECK (kind IN ('unknown_mint', 'unrecorded_mint', 'preclaimed_row')),
  intent_hash TEXT,
  state_version INTEGER,
  confirmed_at TEXT,
  local_id TEXT,
  recipient TEXT,
  game_key TEXT,
  utc_day INTEGER,
  queue_row_id INTEGER,
  detail TEXT,
  detected_at INTEGER NOT NULL DEFAULT (strftime('%s','now')),
  -- Re-reading a page must not duplicate a finding. Empty strings stand in for NULL so
  -- the key compares (SQLite treats NULLs as distinct in UNIQUE).
  dedupe_key TEXT NOT NULL UNIQUE
);

CREATE INDEX IF NOT EXISTS idx_mint_gate_alerts_kind ON mint_gate_alerts(kind);
CREATE INDEX IF NOT EXISTS idx_mint_gate_alerts_local_id ON mint_gate_alerts(local_id);
