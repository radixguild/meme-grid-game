-- ═══ Mint-gate watcher: positive control (services/mint-gate-watch.ts) ═══
-- A watcher that cannot see gate mints at all (event name, emitter path or
-- filter not matching the real Gateway) would report no findings, the same as
-- a quiet gate. These columns and the table let it show the server's own gate
-- mints it did see, and warn when a mint the server made through the gate was
-- never seen.

-- own_mints_seen:     gate mints matched to a queue row's tx_hash, all runs
-- last_run_own_mints: the same, in the last run
-- caught_up_at:       unix seconds when the last run that read to the end of the stream started
-- gate_path_since:    unix seconds when a run first saw the mint worker set to mint through
--                     this gate (NFT_MINT_VIA_GATE); NULL while it is not. Queue rows minted
--                     before it went through the raw badge and are not expected on the gate.
-- unmatched_own_mints: gate-path queue rows minted before caught_up_at that no run saw
-- blind_warning:      one line describing the above; NULL when it is 0
ALTER TABLE mint_gate_watch_state ADD COLUMN own_mints_seen INTEGER NOT NULL DEFAULT 0;
ALTER TABLE mint_gate_watch_state ADD COLUMN last_run_own_mints INTEGER NOT NULL DEFAULT 0;
ALTER TABLE mint_gate_watch_state ADD COLUMN caught_up_at INTEGER;
ALTER TABLE mint_gate_watch_state ADD COLUMN gate_path_since INTEGER;
ALTER TABLE mint_gate_watch_state ADD COLUMN unmatched_own_mints INTEGER NOT NULL DEFAULT 0;
ALTER TABLE mint_gate_watch_state ADD COLUMN blind_warning TEXT;

-- Every gate-mint transaction the watcher saw that this server submitted.
-- record = 'queue' (a queue row holds it as tx_hash) or 'signer' (only the
-- transactions table has it: an unrecorded_mint). Either one proves the
-- watcher saw that transaction on-ledger.
CREATE TABLE IF NOT EXISTS mint_gate_own_seen (
  gate TEXT NOT NULL,
  intent_hash TEXT NOT NULL,
  state_version INTEGER,
  record TEXT NOT NULL CHECK (record IN ('queue', 'signer')),
  seen_at INTEGER NOT NULL DEFAULT (strftime('%s','now')),
  PRIMARY KEY (gate, intent_hash)
);
