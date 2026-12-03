/**
 * Mint-gate watcher — flags gate mints this server did not make.
 *
 * Why: once the mint gate is the collection's only minter (docs/MINT-GATE.md),
 * a stolen operator key can still mint up to the gate's daily cap of real
 * catalog NFTs per UTC day to accounts of the thief's choice. Those NFTs carry
 * the same data as legitimate ones, so nothing on-chain tells them apart. What
 * does: every legitimate gate mint is a transaction this server signed and
 * recorded. This job pages the gate's committed transactions from the Gateway
 * and compares each GateMintEvent's intent hash with the server's own records.
 *
 * Findings (table mint_gate_alerts, migration 018):
 *   unknown_mint     the intent hash is in neither nft_mint_queue.tx_hash nor the
 *                    signer's transactions table: this server never submitted it.
 *   unrecorded_mint  the signer submitted it (transactions table), but no queue
 *                    row holds it as tx_hash. The worker writes tx_hash only after
 *                    waitForCommit sees success, so a commit wait that timed out
 *                    leaves this. Not a theft signal; logged as a warning.
 *   preclaimed_row   a queue row whose local id an unknown mint already took, or
 *                    that the gate refused with "local id already minted". That
 *                    player will not get the NFT from the server.
 * Each new finding is one log line ([mint-watch] ALERT/WARN) and shows in the
 * admin stats (GET /api/admin/stats → mint_watch). There is no paging service.
 *
 * Positive control: no findings looks the same whether the gate is quiet or the
 * watcher cannot see gate mints at all (an event name or emitter path that does
 * not match the real Gateway, or a filter that misses mint transactions). So it
 * also counts the server's own gate mints it saw ("own mints seen", table
 * mint_gate_own_seen, migration 019) and, after a run that read to the end of
 * the stream, warns ([mint-watch] WARN blind) when a queue row the server minted
 * through this gate before that run started was never seen. Rows minted before
 * the watcher first saw NFT_MINT_VIA_GATE on for this gate are not checked: they
 * went through the raw badge, not the gate. "First saw" is counted again from
 * each watcher start (startMintWatch): the mint path comes from the environment,
 * which changes only with a restart, and the watcher may have been off while the
 * worker minted through the raw badge (a rollback). So the check covers gate
 * mints made since the watcher last started; a blind warning from before a
 * restart is cleared by the first run that reads to the end of the stream and
 * is raised again by the next gate mint that goes unseen.
 *
 * What it does not do: pause the gate (that needs the owner or pauser badge,
 * which this server must not hold), or tell an operator in real time. Someone
 * has to read the log or the admin page. It also trusts this server's database:
 * a thief who controls the server box itself can write the records it checks.
 *
 * Off unless NFT_MINT_WATCH is 1/true. Read-only: it needs no key and signs
 * nothing. Needs NFT_MINT_GATE_COMPONENT.
 *
 * Gateway shapes: the request and the event JSON follow the Gateway's documented
 * /stream/transactions schema (receipt_events opt-in, programmatic SBOR JSON
 * with field_name). No deployed gate exists yet, so they have not been checked
 * against a real GateMintEvent. A page this parser cannot read stops the run
 * and is reported; it is never skipped. Check at rollout step 3.
 */

import { getDb } from "../db/connection";
import { getNetwork } from "../config/env";
import { GATEWAY_URL } from "./signer";
import { buildNftLocalId, getMintPath } from "./nft-minter";

// ── Config ──────────────────────────────────────────────────────────────

export type WatchConfig =
  | { mode: "off" }
  | { mode: "on"; gate: string; intervalMs: number }
  | { mode: "misconfigured"; reason: string };

export const DEFAULT_WATCH_INTERVAL_S = 300;
const MIN_WATCH_INTERVAL_S = 60;

export function getWatchConfig(): WatchConfig {
  const flag = (process.env.NFT_MINT_WATCH ?? "").trim().toLowerCase();
  if (flag === "" || flag === "0" || flag === "false") return { mode: "off" };
  if (flag !== "1" && flag !== "true") {
    return { mode: "misconfigured", reason: "NFT_MINT_WATCH is not one of 1, true, 0, false" };
  }
  const net = getNetwork() === "mainnet" ? "rdx" : "tdx_2_";
  const gate = (process.env.NFT_MINT_GATE_COMPONENT ?? "").trim();
  if (!new RegExp(`^component_${net}1[a-z0-9]+$`).test(gate)) {
    return { mode: "misconfigured", reason: "NFT_MINT_WATCH is on but NFT_MINT_GATE_COMPONENT is missing or not a component address on this network" };
  }
  const rawInterval = (process.env.NFT_MINT_WATCH_INTERVAL_SECONDS ?? "").trim();
  let seconds = DEFAULT_WATCH_INTERVAL_S;
  if (rawInterval !== "") {
    if (!/^\d{1,7}$/.test(rawInterval) || Number(rawInterval) < MIN_WATCH_INTERVAL_S) {
      return { mode: "misconfigured", reason: `NFT_MINT_WATCH_INTERVAL_SECONDS must be a whole number ≥ ${MIN_WATCH_INTERVAL_S}` };
    }
    seconds = Number(rawInterval);
  }
  return { mode: "on", gate, intervalMs: seconds * 1000 };
}

// ── Gateway request and parsing (pure) ──────────────────────────────────

export const PAGE_LIMIT = 100;
/** Pages read per run; the next run continues from the saved state version. */
export const MAX_PAGES_PER_RUN = 20;

/**
 * Body for POST /stream/transactions: committed transactions that touched the
 * gate, oldest first, from `fromStateVersion` on, with receipt events.
 * Every gate mint writes the gate's state (minted_today, total_minted), so the
 * gate is an affected entity of every mint transaction.
 */
export function buildStreamRequest(gate: string, fromStateVersion: number, cursor?: string, atStateVersion?: number) {
  return {
    ...(atStateVersion !== undefined ? { at_ledger_state: { state_version: atStateVersion } } : {}),
    from_ledger_state: { state_version: fromStateVersion },
    ...(cursor ? { cursor } : {}),
    limit_per_page: PAGE_LIMIT,
    kind_filter: "User",
    affected_global_entities_filter: [gate],
    order: "Asc",
    opt_ins: { receipt_events: true },
  };
}

export interface GateMint {
  localId: string | null;
  recipient: string | null;
  gameKey: string | null;
  utcDay: number | null;
  /** Set when the event's fields could not be read; the mint is still reported. */
  parseError?: string;
}

export interface StreamTx {
  stateVersion: number;
  intentHash: string | null;
  confirmedAt: string | null;
  mints: GateMint[];
}

export interface StreamPage {
  ledgerStateVersion: number;
  nextCursor: string | null;
  txs: StreamTx[];
}

/** Programmatic JSON prints a string local id as "<id>". */
function bareLocalId(v: string): string {
  return v.startsWith("<") && v.endsWith(">") ? v.slice(1, -1) : v;
}

function parseGateMint(data: unknown): GateMint {
  const fields = (data as { fields?: unknown })?.fields;
  if (!Array.isArray(fields)) {
    return { localId: null, recipient: null, gameKey: null, utcDay: null, parseError: "event data has no fields" };
  }
  const field = (name: string) =>
    (fields as Array<{ field_name?: string; value?: unknown }>).find((f) => f?.field_name === name)?.value;
  const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : null);
  const localIdRaw = str(field("local_id"));
  const recipient = str(field("recipient"));
  const gameKey = str(field("game_key"));
  const dayRaw = field("utc_day");
  const utcDay = typeof dayRaw === "string" && /^-?\d{1,15}$/.test(dayRaw) ? Number(dayRaw) : null;
  const mint: GateMint = { localId: localIdRaw ? bareLocalId(localIdRaw) : null, recipient, gameKey, utcDay };
  const missing = [
    !mint.localId && "local_id",
    !recipient && "recipient",
    !gameKey && "game_key",
    utcDay === null && "utc_day",
  ].filter(Boolean);
  if (missing.length) mint.parseError = `unreadable field(s): ${missing.join(", ")}`;
  return mint;
}

/**
 * Read one /stream/transactions page. Throws when the page itself cannot be
 * trusted to be complete (no items array, an item without a state version, a
 * committed transaction without the events opt-in): skipping it would hide
 * mints. A GateMintEvent whose fields cannot be read is kept, with parseError.
 */
export function parseStreamPage(json: unknown, gate: string): StreamPage {
  const page = json as {
    ledger_state?: { state_version?: unknown };
    next_cursor?: unknown;
    items?: unknown;
  };
  const ledgerStateVersion = page?.ledger_state?.state_version;
  if (typeof ledgerStateVersion !== "number") throw new Error("stream page has no ledger_state.state_version");
  if (!Array.isArray(page.items)) throw new Error("stream page has no items array");
  const cursor = page.next_cursor;
  if (cursor !== undefined && cursor !== null && (typeof cursor !== "string" || cursor === "")) {
    throw new Error("stream page has a malformed next_cursor");
  }

  const txs: StreamTx[] = page.items.map((raw: any, i: number) => {
    if (typeof raw?.state_version !== "number") throw new Error(`stream item ${i} has no state_version`);
    const tx: StreamTx = {
      stateVersion: raw.state_version,
      intentHash: typeof raw.intent_hash === "string" && raw.intent_hash ? raw.intent_hash : null,
      confirmedAt: typeof raw.confirmed_at === "string" ? raw.confirmed_at : null,
      mints: [],
    };
    // A failed transaction mints nothing (its state changes are discarded).
    if (raw.transaction_status !== "CommittedSuccess") return tx;
    const events = raw.receipt?.events;
    if (!Array.isArray(events)) {
      throw new Error(`committed item at state version ${raw.state_version} has no receipt.events (events opt-in missing?)`);
    }
    for (const ev of events) {
      if (ev?.name !== "GateMintEvent") continue;
      if (ev?.emitter?.entity?.entity_address !== gate) continue; // another component's event of the same name
      tx.mints.push(parseGateMint(ev.data));
    }
    return tx;
  });

  return { ledgerStateVersion, nextCursor: typeof cursor === "string" ? cursor : null, txs };
}

// ── Classification against the server's records ────────────────────────

export type AlertKind = "unknown_mint" | "unrecorded_mint" | "preclaimed_row";

export interface MintAlert {
  kind: AlertKind;
  intentHash: string | null;
  stateVersion: number | null;
  confirmedAt: string | null;
  localId: string | null;
  recipient: string | null;
  gameKey: string | null;
  utcDay: number | null;
  queueRowId: number | null;
  detail: string;
}

/** The gate builds ids as "<key>_<unlock_id>"; split one back. */
export function splitGateLocalId(localId: string): { key: string; unlockId: number } | null {
  const m = /^([a-z0-9_]{1,40})_(\d{1,15})$/.exec(localId);
  return m ? { key: m[1], unlockId: Number(m[2]) } : null;
}

const ALREADY_MINTED = "local id already minted";

function serverRecord(intentHash: string | null): "queue" | "signer" | null {
  if (!intentHash) return null;
  const db = getDb();
  if (db.prepare("SELECT 1 FROM nft_mint_queue WHERE tx_hash = ? LIMIT 1").get(intentHash)) return "queue";
  if (db.prepare("SELECT 1 FROM transactions WHERE intent_hash = ? LIMIT 1").get(intentHash)) return "signer";
  return null;
}

/** Alerts for one transaction's gate mints. Pure apart from DB reads. */
export function classifyTx(tx: StreamTx): MintAlert[] {
  return checkTx(tx).alerts;
}

/** As classifyTx, plus which server record (if any) holds the transaction. */
function checkTx(tx: StreamTx): { record: "queue" | "signer" | null; alerts: MintAlert[] } {
  if (tx.mints.length === 0) return { record: null, alerts: [] };
  const record = serverRecord(tx.intentHash);
  if (record === "queue") return { record, alerts: [] };

  const alerts: MintAlert[] = [];
  for (const mint of tx.mints) {
    const base = {
      intentHash: tx.intentHash,
      stateVersion: tx.stateVersion,
      confirmedAt: tx.confirmedAt,
      localId: mint.localId,
      recipient: mint.recipient,
      gameKey: mint.gameKey,
      utcDay: mint.utcDay,
    };
    const note = mint.parseError ? ` (${mint.parseError})` : "";
    if (record === "signer") {
      alerts.push({ ...base, kind: "unrecorded_mint", queueRowId: null,
        detail: `server submitted this transaction but no nft_mint_queue row holds it as tx_hash${note}` });
      continue;
    }
    alerts.push({ ...base, kind: "unknown_mint", queueRowId: null,
      detail: `gate mint not made by this server${tx.intentHash ? "" : " (no intent hash)"}${note}` });

    const row = preclaimedRowFor(mint.localId);
    if (row) alerts.push({ ...base, kind: "preclaimed_row", queueRowId: row.id, detail: row.detail });
  }
  return { record, alerts };
}

/**
 * The queue row whose local id an unknown mint took, if one exists and was not
 * already minted by the server. A thief who mints `<key>_<next id>` before the
 * server gets there leaves that row unmintable.
 */
function preclaimedRowFor(localId: string | null): { id: number; detail: string } | null {
  if (!localId) return null;
  const parts = splitGateLocalId(localId);
  if (!parts) return null;
  const row = getDb()
    .prepare("SELECT id, nft_key, nft_unlock_id, status FROM nft_mint_queue WHERE nft_unlock_id = ? AND status != 'minted'")
    .get(parts.unlockId) as { id: number; nft_key: string; nft_unlock_id: number; status: string } | undefined;
  if (!row || buildNftLocalId(row.nft_key, row.nft_unlock_id) !== localId) return null;
  return { id: row.id, detail: `queue row ${row.id} (${row.status}) has local id ${localId}, already taken by an unknown gate mint` };
}

/**
 * Re-check every unknown mint already on record against the queue. A thief can
 * mint an id before the server has queued that unlock (ids are sequential), so
 * the row only appears on a later run. Does not depend on last_error text.
 */
export function preclaimedRowsFromAlerts(gate: string): MintAlert[] {
  const unknown = getDb()
    .prepare("SELECT DISTINCT local_id, intent_hash, state_version, confirmed_at, recipient, game_key, utc_day FROM mint_gate_alerts WHERE gate = ? AND kind = 'unknown_mint' AND local_id IS NOT NULL")
    .all(gate) as Array<{ local_id: string; intent_hash: string | null; state_version: number | null; confirmed_at: string | null; recipient: string | null; game_key: string | null; utc_day: number | null }>;
  const alerts: MintAlert[] = [];
  for (const u of unknown) {
    const row = preclaimedRowFor(u.local_id);
    if (!row) continue;
    alerts.push({
      kind: "preclaimed_row", intentHash: u.intent_hash, stateVersion: u.state_version, confirmedAt: u.confirmed_at,
      localId: u.local_id, recipient: u.recipient, gameKey: u.game_key, utcDay: u.utc_day,
      queueRowId: row.id, detail: row.detail,
    });
  }
  return alerts;
}

/** Queue rows the gate refused with "local id already minted" (from last_error). */
export function preclaimedRowsFromErrors(): MintAlert[] {
  const rows = getDb()
    .prepare("SELECT id, nft_key, nft_unlock_id, radix_address FROM nft_mint_queue WHERE status = 'failed' AND last_error LIKE ?")
    .all(`%${ALREADY_MINTED}%`) as Array<{ id: number; nft_key: string; nft_unlock_id: number; radix_address: string }>;
  return rows.map((r) => ({
    kind: "preclaimed_row" as const,
    intentHash: null, stateVersion: null, confirmedAt: null,
    localId: buildNftLocalId(r.nft_key, r.nft_unlock_id),
    recipient: r.radix_address, gameKey: r.nft_key, utcDay: null,
    queueRowId: r.id,
    detail: `queue row ${r.id} failed with "${ALREADY_MINTED}"`,
  }));
}

// ── Persistence ─────────────────────────────────────────────────────────

/** One finding per (gate, kind, subject). A preclaimed row is one alert whichever check found it first. */
function dedupeKey(gate: string, a: MintAlert): string {
  if (a.kind === "preclaimed_row") return `preclaimed_row|${gate}|row:${a.queueRowId}`;
  return `${a.kind}|${gate}|${a.intentHash ?? `sv:${a.stateVersion}`}|${a.localId ?? ""}`;
}

/** Insert alerts; returns the ones that were new. */
function recordAlerts(gate: string, alerts: MintAlert[]): MintAlert[] {
  const insert = getDb().prepare(`
    INSERT OR IGNORE INTO mint_gate_alerts
      (gate, kind, intent_hash, state_version, confirmed_at, local_id, recipient, game_key, utc_day, queue_row_id, detail, dedupe_key)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  return alerts.filter((a) =>
    insert.run(gate, a.kind, a.intentHash, a.stateVersion, a.confirmedAt, a.localId, a.recipient,
      a.gameKey, a.utcDay, a.queueRowId, a.detail, dedupeKey(gate, a)).changes > 0,
  );
}

function logAlert(a: MintAlert): void {
  const what = [
    a.localId && `local_id=${a.localId}`,
    a.recipient && `recipient=${a.recipient}`,
    a.intentHash && `tx=${a.intentHash}`,
    a.queueRowId !== null && `queue_row=${a.queueRowId}`,
  ].filter(Boolean).join(" ");
  if (a.kind === "unrecorded_mint") console.warn(`[mint-watch] WARN ${a.kind}: ${a.detail} ${what}`);
  else console.error(`[mint-watch] ALERT ${a.kind}: ${a.detail} ${what}`);
}

/**
 * Store a sighting of one of this server's gate-mint transactions. Returns true
 * when it is new and a queue row holds it (an "own mint seen").
 */
function recordOwnSeen(gate: string, tx: StreamTx, record: "queue" | "signer"): boolean {
  if (!tx.intentHash) return false;
  const changes = getDb()
    .prepare("INSERT OR IGNORE INTO mint_gate_own_seen (gate, intent_hash, state_version, record) VALUES (?, ?, ?, ?)")
    .run(gate, tx.intentHash, tx.stateVersion, record).changes;
  return changes > 0 && record === "queue";
}

/**
 * Seconds of slack before a minted queue row counts as missed. The worker
 * writes minted_at after it sees the commit, so the commit is earlier; the
 * slack covers a Gateway node that serves the stream a little behind the one
 * that confirmed the commit.
 */
export const BLIND_GRACE_S = 60;

/**
 * Queue rows the server minted through this gate, between gatePathSince and
 * (caughtUpAt − BLIND_GRACE_S), whose tx_hash no run saw on the gate. Each one
 * was committed before a run that read the stream to its end, so a watcher that
 * sees the gate's mints must have seen it.
 */
export function unmatchedOwnMints(gate: string, gatePathSince: number, caughtUpAt: number): { count: number; sample: string[] } {
  const where = `
    FROM nft_mint_queue q
    WHERE q.status = 'minted' AND q.tx_hash IS NOT NULL
      AND q.minted_at >= ? AND q.minted_at < ?
      AND NOT EXISTS (SELECT 1 FROM mint_gate_own_seen s WHERE s.gate = ? AND s.intent_hash = q.tx_hash)`;
  const args = [gatePathSince, caughtUpAt - BLIND_GRACE_S, gate];
  const db = getDb();
  const count = (db.prepare(`SELECT COUNT(*) AS c ${where}`).get(...args) as { c: number }).c;
  const sample = count === 0 ? [] : (db.prepare(`SELECT q.tx_hash ${where} ORDER BY q.minted_at LIMIT 3`).all(...args) as Array<{ tx_hash: string }>).map((r) => r.tx_hash);
  return { count, sample };
}

/**
 * Note when the mint worker is set to mint through this gate, and run the
 * blind check when this run read to the end of the stream. Returns the
 * warning line, or null.
 */
function updatePositiveControl(gate: string, startedAt: number, caughtUp: boolean, ownThisRun: number): string | null {
  const db = getDb();
  const path = getMintPath();
  const onGate = path.mode === "gate" && path.gate === gate;
  if (onGate) db.prepare("UPDATE mint_gate_watch_state SET gate_path_since = COALESCE(gate_path_since, ?) WHERE gate = ?").run(startedAt, gate);
  else db.prepare("UPDATE mint_gate_watch_state SET gate_path_since = NULL WHERE gate = ?").run(gate);
  if (caughtUp) db.prepare("UPDATE mint_gate_watch_state SET caught_up_at = ? WHERE gate = ?").run(startedAt, gate);

  const st = db.prepare("SELECT gate_path_since, caught_up_at FROM mint_gate_watch_state WHERE gate = ?").get(gate) as
    { gate_path_since: number | null; caught_up_at: number | null };
  let warning: string | null = null;
  let unmatched = 0;
  if (st.gate_path_since !== null && st.caught_up_at !== null) {
    const u = unmatchedOwnMints(gate, st.gate_path_since, st.caught_up_at);
    unmatched = u.count;
    if (u.count > 0) {
      warning = `${u.count} mint(s) this server made through the gate were never seen on it (e.g. ${u.sample.join(", ")}); the watcher may be blind`;
    }
  }
  db.prepare(`
    UPDATE mint_gate_watch_state
    SET last_run_own_mints = ?, unmatched_own_mints = ?, blind_warning = ?,
        -- record is what held the hash when the watcher first saw it. A 'signer'
        -- sighting whose tx_hash the worker wrote afterwards counts too.
        own_mints_seen = (
          SELECT COUNT(*) FROM mint_gate_own_seen s
          WHERE s.gate = ?
            AND (s.record = 'queue' OR EXISTS (SELECT 1 FROM nft_mint_queue q WHERE q.tx_hash = s.intent_hash))
        )
    WHERE gate = ?
  `).run(ownThisRun, unmatched, warning, gate, gate);
  return warning;
}

function readWatermark(gate: string): number {
  const db = getDb();
  db.prepare("INSERT OR IGNORE INTO mint_gate_watch_state (gate) VALUES (?)").run(gate);
  return (db.prepare("SELECT last_state_version FROM mint_gate_watch_state WHERE gate = ?").get(gate) as any).last_state_version;
}

// ── One run ─────────────────────────────────────────────────────────────

export type FetchPage = (body: unknown) => Promise<unknown>;

export interface RunResult {
  ok: boolean;
  txsChecked: number;
  /** null when the saved state version could not be read. */
  lastStateVersion: number | null;
  newAlerts: MintAlert[];
  /** This server's gate mints (queue rows) first seen in this run. */
  ownMintsSeen: number;
  /** Set when a minted gate-path queue row was never seen (see unmatchedOwnMints). */
  blindWarning: string | null;
  error?: string;
}

/** POST /stream/transactions on this server's Gateway. */
export async function fetchStreamPage(body: unknown): Promise<unknown> {
  const res = await fetch(`${GATEWAY_URL}/stream/transactions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Gateway ${res.status}`);
  return res.json();
}

/**
 * Read the gate's transactions since the saved state version, record and log
 * new findings, and advance the saved state version past each page only after
 * that page's findings are stored. A failure leaves the state version where
 * the last stored page put it, so the next run re-reads, never skips.
 *
 * Never rejects: a database or Gateway failure is logged, stored as last_error
 * when the database allows it, and returned with ok: false.
 */
export async function runWatchOnce(gate: string, fetchPage: FetchPage = fetchStreamPage): Promise<RunResult> {
  const startedAt = Math.floor(Date.now() / 1000);
  let last: number | null = null;
  let txsChecked = 0;
  let ownMintsSeen = 0;
  const newAlerts: MintAlert[] = [];

  try {
    const db = getDb();
    let mark = readWatermark(gate);
    last = mark;
    let cursor: string | undefined;
    let atStateVersion: number | undefined;
    let caughtUp = false;
    const from = mark + 1;
    for (let pageNo = 0; pageNo < MAX_PAGES_PER_RUN; pageNo++) {
      const page = parseStreamPage(await fetchPage(buildStreamRequest(gate, from, cursor, atStateVersion)), gate);
      // Pin later pages of this run to the first page's ledger state, so the cursor stays valid.
      atStateVersion ??= page.ledgerStateVersion;

      const fresh = page.txs.filter((t) => t.stateVersion > mark);
      db.transaction(() => {
        for (const tx of fresh) {
          const { record, alerts } = checkTx(tx);
          if (record && recordOwnSeen(gate, tx, record)) ownMintsSeen++;
          newAlerts.push(...recordAlerts(gate, alerts));
        }
        if (fresh.length) {
          mark = Math.max(mark, ...fresh.map((t) => t.stateVersion));
          db.prepare("UPDATE mint_gate_watch_state SET last_state_version = ? WHERE gate = ?").run(mark, gate);
        }
      })();
      last = mark;
      txsChecked += fresh.length;
      if (!page.nextCursor) {
        caughtUp = true;
        break;
      }
      cursor = page.nextCursor;
    }

    newAlerts.push(...recordAlerts(gate, preclaimedRowsFromAlerts(gate)));
    newAlerts.push(...recordAlerts(gate, preclaimedRowsFromErrors()));
    const blindWarning = updatePositiveControl(gate, startedAt, caughtUp, ownMintsSeen);
    db.prepare("UPDATE mint_gate_watch_state SET last_run_at = ?, last_ok_at = ?, last_error = NULL WHERE gate = ?")
      .run(startedAt, startedAt, gate);
    newAlerts.forEach(logAlert);
    if (blindWarning) console.warn(`[mint-watch] WARN blind: ${blindWarning}`);
    return { ok: true, txsChecked, lastStateVersion: last, newAlerts, ownMintsSeen, blindWarning };
  } catch (err: any) {
    const error = String(err?.message ?? err).slice(0, 200);
    try {
      getDb().prepare("UPDATE mint_gate_watch_state SET last_run_at = ?, last_error = ? WHERE gate = ?").run(startedAt, error, gate);
    } catch (storeErr: any) {
      console.error(`[mint-watch] could not store the run error: ${String(storeErr?.message ?? storeErr).slice(0, 200)}`);
    }
    newAlerts.forEach(logAlert); // pages stored before the failure still report
    console.error(`[mint-watch] run failed at state version ${last ?? "unknown"}: ${error}`);
    return { ok: false, txsChecked, lastStateVersion: last, newAlerts, ownMintsSeen, blindWarning: null, error };
  }
}

// ── Admin status ────────────────────────────────────────────────────────

/** The `mint_watch` block of GET /api/admin/stats. */
export function getMintWatchStatus() {
  const config = getWatchConfig();
  const base = {
    mode: config.mode,
    reason: config.mode === "misconfigured" ? config.reason : null,
    gate: config.mode === "on" ? config.gate : null,
  };
  if (config.mode !== "on") return { ...base, state: null, counts: null, recent: [], warnings: [] as string[] };
  const db = getDb();
  const state = (db.prepare(`
    SELECT last_state_version, last_run_at, last_ok_at, last_error, own_mints_seen, last_run_own_mints,
           caught_up_at, gate_path_since, unmatched_own_mints, blind_warning
    FROM mint_gate_watch_state WHERE gate = ?
  `).get(config.gate) ?? null) as {
    last_state_version: number; last_run_at: number | null; last_ok_at: number | null; last_error: string | null;
    own_mints_seen: number; last_run_own_mints: number; caught_up_at: number | null; gate_path_since: number | null;
    unmatched_own_mints: number; blind_warning: string | null;
  } | null;
  const counts = { unknown_mint: 0, unrecorded_mint: 0, preclaimed_row: 0 };
  for (const r of db.prepare("SELECT kind, COUNT(*) AS c FROM mint_gate_alerts WHERE gate = ? GROUP BY kind").all(config.gate) as Array<{ kind: AlertKind; c: number }>) {
    counts[r.kind] = r.c;
  }
  const recent = db.prepare(`
    SELECT kind, intent_hash, local_id, recipient, game_key, queue_row_id, detail, detected_at
    FROM mint_gate_alerts WHERE gate = ? ORDER BY id DESC LIMIT 20
  `).all(config.gate);
  return { ...base, state, counts, recent, warnings: watchWarnings(state, config.intervalMs, Math.floor(Date.now() / 1000)) };
}

/**
 * Reasons the admin panel should show the watcher as not trustworthy right
 * now: the last run failed, no run has finished for 3 intervals, or own gate
 * mints went unseen.
 */
export function watchWarnings(
  state: { last_ok_at: number | null; last_error: string | null; blind_warning: string | null } | null,
  intervalMs: number,
  nowS: number,
): string[] {
  if (!state) return ["no run yet"];
  const out: string[] = [];
  if (state.last_error) out.push(`last run failed: ${state.last_error}`);
  if (state.last_ok_at === null) out.push("no run has finished yet");
  else if (nowS - state.last_ok_at > (3 * intervalMs) / 1000) out.push("no run has finished in 3 intervals");
  if (state.blind_warning) out.push(state.blind_warning);
  return out;
}

// ── Scheduler ───────────────────────────────────────────────────────────

/**
 * The scheduled callback: one run at a time, and it never rejects. It runs as
 * `void tick()` and from setInterval, where a rejection would be unhandled and
 * Node would exit the server. A failure is logged; the saved state version is
 * left as it was, and the next interval tries again.
 */
export function makeWatchTick(gate: string, run: (gate: string) => Promise<unknown> = runWatchOnce): () => Promise<void> {
  let running = false;
  return async () => {
    if (running) return; // a slow run is still paging; never overlap
    running = true;
    try {
      await run(gate);
    } catch (err: any) {
      console.error(`[mint-watch] run threw: ${String(err?.message ?? err).slice(0, 200)}`);
    } finally {
      running = false;
    }
  };
}

/**
 * Forget when the worker was first seen minting through this gate. Called when
 * the watcher starts: gate_path_since is only known to hold while a watcher
 * process is running and seeing the path. Across a stop it may not (gate rolled
 * back to the raw badge with the watcher off), and rows minted then would be
 * reported as gate mints the watcher missed. The first run sets it again if
 * the path is on. Never throws: this runs during server start.
 */
function resetGatePathSince(gate: string): void {
  try {
    getDb().prepare("UPDATE mint_gate_watch_state SET gate_path_since = NULL WHERE gate = ?").run(gate);
  } catch (err: any) {
    console.error(`[mint-watch] could not reset gate_path_since: ${String(err?.message ?? err).slice(0, 200)}`);
  }
}

/** Start the watcher if NFT_MINT_WATCH is on. Returns the timer, or null. */
export function startMintWatch(): NodeJS.Timeout | null {
  const config = getWatchConfig();
  if (config.mode === "off") {
    console.log("[mint-watch] off (NFT_MINT_WATCH not set)");
    return null;
  }
  if (config.mode === "misconfigured") {
    console.error(`[mint-watch] not running: ${config.reason}`);
    return null;
  }
  resetGatePathSince(config.gate);
  const tick = makeWatchTick(config.gate);
  console.log(`[mint-watch] started for ${config.gate} (every ${config.intervalMs / 1000}s)`);
  void tick();
  return setInterval(tick, config.intervalMs);
}
