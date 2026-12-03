/**
 * Mint-gate watcher (services/mint-gate-watch.ts): flags every GateMintEvent
 * whose intent hash this server never submitted, and queue rows whose local id
 * such a mint took.
 *
 * The Gateway responses below are CONSTRUCTED to the Gateway's documented
 * /stream/transactions shape (receipt_events opt-in, programmatic SBOR JSON with
 * field_name). No mint gate is deployed, so none is a recorded live response.
 * Nothing here touches the network.
 */
process.env.DB_PATH = ":memory:";
process.env.RADIX_NETWORK = "mainnet";

import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { getDb, closeDb } from "../../db/connection";
import { runMigrations } from "../../db/migrations/runner";
import {
  buildStreamRequest, parseStreamPage, runWatchOnce, getWatchConfig, getMintWatchStatus,
  splitGateLocalId, DEFAULT_WATCH_INTERVAL_S, makeWatchTick, watchWarnings, BLIND_GRACE_S, startMintWatch,
} from "../mint-gate-watch";
import { failureText } from "../nft-minter";
import { MAINNET_ACCOUNTS } from "../../__tests__/fixtures/addresses";

// ⚠️ NOT a gate. The live meme-nfts component's public address, used only because
// the config check wants a mainnet component address. Never copy it into
// NFT_MINT_GATE_COMPONENT. OTHER_COMPONENT is a made-up string (compared, never parsed).
const GATE = "component_rdx1cq9z0p42ndk4ckvpha3tu3g7h2fr4k373htcmfl4d6zvgjl8s028wv";
const OTHER_COMPONENT = "component_rdx1other_component_for_tests";
const PLAYER = MAINNET_ACCOUNTS[0];
const THIEF = MAINNET_ACCOUNTS[1];

// ── Constructed Gateway shapes ──────────────────────────────────────────

function gateMintEvent(localId: string, recipient: string, key: string, day = 20_423, minted = 1, emitter = GATE) {
  return {
    name: "GateMintEvent",
    emitter: {
      type: "Method",
      entity: { is_global: true, entity_type: "GlobalGenericComponent", entity_address: emitter },
      object_module_id: "Main",
    },
    data: {
      kind: "Tuple",
      type_name: "GateMintEvent",
      fields: [
        { kind: "NonFungibleLocalId", field_name: "local_id", value: `<${localId}>` },
        { kind: "Reference", type_name: "ComponentAddress", field_name: "recipient", value: recipient },
        { kind: "String", field_name: "game_key", value: key },
        { kind: "I64", field_name: "utc_day", value: String(day) },
        { kind: "U32", field_name: "minted_today", value: String(minted) },
      ],
    },
  };
}

const feeEvent = {
  name: "LockFeeEvent",
  emitter: {
    type: "Method",
    entity: { is_global: false, entity_type: "InternalFungibleVault", entity_address: "internal_vault_rdx1tz00000000000000000000000000000000000000000000000000000" },
    object_module_id: "Main",
  },
  data: { kind: "Tuple", type_name: "LockFeeEvent", fields: [{ kind: "Decimal", field_name: "amount", value: "5" }] },
};

function streamTx(stateVersion: number, intentHash: string | null, events: unknown[], status = "CommittedSuccess") {
  return {
    state_version: stateVersion,
    epoch: 180_000,
    round: 42,
    round_timestamp: "2026-12-01T10:00:00.000Z",
    transaction_status: status,
    payload_hash: `notarizedtransaction_rdx1${stateVersion}`,
    ...(intentHash ? { intent_hash: intentHash } : {}),
    fee_paid: "0.31",
    confirmed_at: "2026-12-01T10:00:00.000Z",
    receipt: { status, events: [feeEvent, ...events] },
  };
}

function streamPage(items: unknown[], nextCursor?: string, ledgerVersion = 900_000) {
  return {
    ledger_state: {
      network: "mainnet",
      state_version: ledgerVersion,
      proposer_round_timestamp: "2026-12-01T10:05:00.000Z",
      epoch: 180_001,
      round: 7,
    },
    ...(nextCursor ? { next_cursor: nextCursor } : {}),
    items,
  };
}

/** A fake Gateway: hands out pages in order and records each request body. */
function fakeGateway(pages: Array<unknown | Error>) {
  const requests: any[] = [];
  const fetchPage = async (body: unknown) => {
    requests.push(body);
    const next = pages.shift();
    if (next === undefined) throw new Error("fake gateway: no more pages");
    if (next instanceof Error) throw next;
    return next;
  };
  return { fetchPage, requests };
}

// ── DB helpers ──────────────────────────────────────────────────────────

/** Queue a mint for PLAYER; returns its unlock id and queue row id. */
function queueRow(key: string, opts: { status?: string; txHash?: string; lastError?: string; mintedAt?: number } = {}) {
  const db = getDb();
  db.prepare("INSERT OR IGNORE INTO players (radix_address) VALUES (?)").run(PLAYER);
  const unlockId = Number(db.prepare(
    "INSERT INTO nft_unlocks (radix_address, nft_key, nft_name, rarity, unlocked_via) VALUES (?, ?, ?, 'common', 'test')",
  ).run(PLAYER, key, key).lastInsertRowid);
  const rowId = Number(db.prepare(
    "INSERT INTO nft_mint_queue (nft_unlock_id, radix_address, nft_key, nft_name, rarity, status, tx_hash, last_error) VALUES (?, ?, ?, ?, 'common', ?, ?, ?)",
  ).run(unlockId, PLAYER, key, key, opts.status ?? "pending", opts.txHash ?? null, opts.lastError ?? null).lastInsertRowid);
  if (opts.mintedAt !== undefined) db.prepare("UPDATE nft_mint_queue SET minted_at = ? WHERE id = ?").run(opts.mintedAt, rowId);
  return { unlockId, rowId };
}

function alerts() {
  return getDb().prepare("SELECT kind, intent_hash, local_id, recipient, queue_row_id FROM mint_gate_alerts ORDER BY id").all() as Array<{
    kind: string; intent_hash: string | null; local_id: string | null; recipient: string | null; queue_row_id: number | null;
  }>;
}

function watchState() {
  return getDb().prepare("SELECT * FROM mint_gate_watch_state WHERE gate = ?").get(GATE) as any;
}

// ── Pure parts ──────────────────────────────────────────────────────────

describe("buildStreamRequest", () => {
  it("asks for committed user transactions that touched the gate, oldest first, with events", () => {
    const body = buildStreamRequest(GATE, 101) as any;
    assert.deepEqual(body.affected_global_entities_filter, [GATE]);
    assert.deepEqual(body.from_ledger_state, { state_version: 101 });
    assert.equal(body.order, "Asc");
    assert.equal(body.kind_filter, "User");
    assert.deepEqual(body.opt_ins, { receipt_events: true });
    assert.equal(body.cursor, undefined);
    assert.equal(body.at_ledger_state, undefined);
  });

  it("carries the cursor and pins later pages to the first page's ledger state", () => {
    const body = buildStreamRequest(GATE, 101, "c2", 900_000) as any;
    assert.equal(body.cursor, "c2");
    assert.deepEqual(body.at_ledger_state, { state_version: 900_000 });
  });
});

describe("parseStreamPage", () => {
  it("reads GateMintEvent fields and strips the local id's angle brackets", () => {
    const page = parseStreamPage(streamPage([streamTx(10, "txid_rdx1a", [gateMintEvent("first_grid_7", THIEF, "first_grid")])]), GATE);
    assert.equal(page.txs.length, 1);
    assert.deepEqual(page.txs[0].mints, [{ localId: "first_grid_7", recipient: THIEF, gameKey: "first_grid", utcDay: 20_423 }]);
    assert.equal(page.txs[0].intentHash, "txid_rdx1a");
    assert.equal(page.nextCursor, null);
  });

  it("ignores the same event name from another component, and other events", () => {
    const page = parseStreamPage(streamPage([
      streamTx(10, "txid_rdx1a", [gateMintEvent("first_grid_7", THIEF, "first_grid", 1, 1, OTHER_COMPONENT)]),
    ]), GATE);
    assert.deepEqual(page.txs[0].mints, []);
  });

  it("reads no mints from a failed transaction", () => {
    const page = parseStreamPage(streamPage([
      streamTx(10, "txid_rdx1a", [gateMintEvent("first_grid_7", THIEF, "first_grid")], "CommittedFailure"),
    ]), GATE);
    assert.deepEqual(page.txs[0].mints, []);
  });

  it("keeps a mint whose fields it cannot read, marked, rather than dropping it", () => {
    const ev = gateMintEvent("first_grid_7", THIEF, "first_grid");
    ev.data.fields = ev.data.fields.filter((f) => f.field_name !== "recipient");
    const page = parseStreamPage(streamPage([streamTx(10, "txid_rdx1a", [ev])]), GATE);
    assert.equal(page.txs[0].mints.length, 1);
    assert.match(page.txs[0].mints[0].parseError ?? "", /recipient/);
  });

  it("throws on a page it cannot trust to be complete", () => {
    assert.throws(() => parseStreamPage({ items: [] }, GATE), /ledger_state/);
    assert.throws(() => parseStreamPage({ ledger_state: { state_version: 1 } }, GATE), /items/);
    assert.throws(() => parseStreamPage(streamPage([{ intent_hash: "x" }]), GATE), /state_version/);
    const noEvents = streamTx(10, "txid_rdx1a", []);
    delete (noEvents.receipt as any).events;
    assert.throws(() => parseStreamPage(streamPage([noEvents]), GATE), /receipt\.events/);
    assert.throws(() => parseStreamPage({ ...streamPage([]), next_cursor: 5 }, GATE), /next_cursor/);
  });
});

describe("splitGateLocalId", () => {
  it("splits <key>_<unlock_id> on the last underscore", () => {
    assert.deepEqual(splitGateLocalId("first_grid_12"), { key: "first_grid", unlockId: 12 });
    assert.equal(splitGateLocalId("no-digits"), null);
  });
});

// ── Runs against a migrated in-memory DB ────────────────────────────────

describe("runWatchOnce", () => {
  let errors: ReturnType<typeof mock.method>;
  let warns: ReturnType<typeof mock.method>;

  beforeEach(() => {
    closeDb();
    runMigrations(getDb());
    errors = mock.method(console, "error", () => {});
    warns = mock.method(console, "warn", () => {});
  });
  afterEach(() => {
    mock.restoreAll();
    closeDb();
  });

  it("passes the server's own mint and flags a mint the server never made", async () => {
    const own = queueRow("first_grid", { status: "minted", txHash: "txid_rdx1server" });
    const gw = fakeGateway([streamPage([
      streamTx(100, "txid_rdx1server", [gateMintEvent(`first_grid_${own.unlockId}`, PLAYER, "first_grid")]),
      streamTx(101, "txid_rdx1pause", []), // a gate call that minted nothing
      streamTx(102, "txid_rdx1thief", [gateMintEvent("first_grid_999", THIEF, "first_grid")]),
    ])]);

    const result = await runWatchOnce(GATE, gw.fetchPage);

    assert.equal(result.ok, true);
    assert.equal(result.txsChecked, 3);
    assert.deepEqual(alerts(), [
      { kind: "unknown_mint", intent_hash: "txid_rdx1thief", local_id: "first_grid_999", recipient: THIEF, queue_row_id: null },
    ]);
    assert.equal(watchState().last_state_version, 102);
    assert.equal(watchState().last_error, null);
    assert.ok(errors.mock.calls.some((c) => /\[mint-watch\] ALERT unknown_mint.*txid_rdx1thief/.test(String(c.arguments[0]))));
  });

  it("treats a hash the signer recorded but no queue row holds as unrecorded, not unknown", async () => {
    getDb().prepare("INSERT INTO transactions (intent_hash, purpose, status) VALUES (?, 'general', 'timeout')").run("txid_rdx1timedout");
    const gw = fakeGateway([streamPage([
      streamTx(100, "txid_rdx1timedout", [gateMintEvent("first_grid_5", PLAYER, "first_grid")]),
    ])]);

    await runWatchOnce(GATE, gw.fetchPage);

    assert.deepEqual(alerts().map((a) => a.kind), ["unrecorded_mint"]);
    assert.ok(warns.mock.calls.some((c) => /WARN unrecorded_mint/.test(String(c.arguments[0]))));
    assert.ok(!errors.mock.calls.some((c) => /ALERT/.test(String(c.arguments[0]))));
  });

  it("links an unknown mint to the pending queue row whose local id it took", async () => {
    const row = queueRow("first_grid");
    const gw = fakeGateway([streamPage([
      streamTx(100, "txid_rdx1thief", [gateMintEvent(`first_grid_${row.unlockId}`, THIEF, "first_grid")]),
    ])]);

    await runWatchOnce(GATE, gw.fetchPage);

    assert.deepEqual(alerts().map((a) => [a.kind, a.queue_row_id]), [["unknown_mint", null], ["preclaimed_row", row.rowId]]);
  });

  it("links a pre-claimed future id once the server queues that unlock", async () => {
    // Thief mints first_grid_1 before unlock 1 exists on the server.
    const gw = fakeGateway([
      streamPage([streamTx(100, "txid_rdx1thief", [gateMintEvent("first_grid_1", THIEF, "first_grid")])]),
      streamPage([]),
    ]);
    await runWatchOnce(GATE, gw.fetchPage);
    assert.deepEqual(alerts().map((a) => a.kind), ["unknown_mint"]);

    const row = queueRow("first_grid");
    assert.equal(row.unlockId, 1);
    await runWatchOnce(GATE, gw.fetchPage);

    assert.deepEqual(alerts().map((a) => [a.kind, a.queue_row_id]), [["unknown_mint", null], ["preclaimed_row", row.rowId]]);
  });

  it("flags a row the gate refused with 'local id already minted', once, however it is found", async () => {
    const row = queueRow("first_grid", {
      status: "failed",
      lastError: "CommittedFailure: …ApplicationError(PanicMessage(\"MintGate: local id already minted @ src/lib.rs:322\"))",
    });
    const gw = fakeGateway([
      streamPage([streamTx(100, "txid_rdx1thief", [gateMintEvent(`first_grid_${row.unlockId}`, THIEF, "first_grid")])]),
      streamPage([]),
    ]);

    await runWatchOnce(GATE, gw.fetchPage);
    await runWatchOnce(GATE, gw.fetchPage);

    assert.deepEqual(alerts().map((a) => [a.kind, a.queue_row_id]), [["unknown_mint", null], ["preclaimed_row", row.rowId]]);
  });

  it("finds an 'already minted' row from last_error alone, with no event seen", async () => {
    const row = queueRow("first_grid", { status: "failed", lastError: "CommittedFailure: MintGate: local id already minted" });
    await runWatchOnce(GATE, fakeGateway([streamPage([])]).fetchPage);
    assert.deepEqual(alerts().map((a) => [a.kind, a.queue_row_id]), [["preclaimed_row", row.rowId]]);
  });

  it("pages with the cursor, then resumes from the saved state version without duplicating", async () => {
    const gw = fakeGateway([
      streamPage([streamTx(100, "txid_rdx1t1", [gateMintEvent("first_grid_901", THIEF, "first_grid")])], "c2", 900_000),
      streamPage([streamTx(205, "txid_rdx1t2", [gateMintEvent("first_grid_902", THIEF, "first_grid")])], undefined, 900_050),
      // next run: the Gateway re-sends 205 (overlap) and one new transaction
      streamPage([
        streamTx(205, "txid_rdx1t2", [gateMintEvent("first_grid_902", THIEF, "first_grid")]),
        streamTx(300, "txid_rdx1t3", [gateMintEvent("first_grid_903", THIEF, "first_grid")]),
      ]),
    ]);

    await runWatchOnce(GATE, gw.fetchPage);
    assert.equal(gw.requests[0].from_ledger_state.state_version, 1);
    assert.equal(gw.requests[1].cursor, "c2");
    assert.deepEqual(gw.requests[1].at_ledger_state, { state_version: 900_000 });
    assert.equal(watchState().last_state_version, 205);

    await runWatchOnce(GATE, gw.fetchPage);
    assert.equal(gw.requests[2].from_ledger_state.state_version, 206);
    assert.equal(gw.requests[2].cursor, undefined);
    assert.deepEqual(alerts().map((a) => a.intent_hash), ["txid_rdx1t1", "txid_rdx1t2", "txid_rdx1t3"]);
  });

  it("on a Gateway failure keeps what it stored, records the error, and re-reads next time", async () => {
    const gw = fakeGateway([
      streamPage([streamTx(100, "txid_rdx1t1", [gateMintEvent("first_grid_901", THIEF, "first_grid")])], "c2"),
      new Error("Gateway 503"),
    ]);

    const result = await runWatchOnce(GATE, gw.fetchPage);

    assert.equal(result.ok, false);
    assert.equal(alerts().length, 1);
    assert.equal(watchState().last_state_version, 100);
    assert.match(watchState().last_error, /503/);
    assert.equal(watchState().last_ok_at, null);
    assert.ok(errors.mock.calls.some((c) => /ALERT unknown_mint/.test(String(c.arguments[0]))));
  });

  it("does not move past a page it cannot read", async () => {
    const result = await runWatchOnce(GATE, fakeGateway([{ unexpected: true }]).fetchPage);
    assert.equal(result.ok, false);
    assert.equal(watchState().last_state_version, 0);
    assert.match(watchState().last_error, /ledger_state/);
  });

  it("reports a mint with no intent hash as unknown", async () => {
    await runWatchOnce(GATE, fakeGateway([streamPage([streamTx(100, null, [gateMintEvent("first_grid_9", THIEF, "first_grid")])])]).fetchPage);
    assert.deepEqual(alerts().map((a) => [a.kind, a.intent_hash]), [["unknown_mint", null]]);
  });
});

// ── M2: a scheduled run never rejects ───────────────────────────────────

describe("runs never reject (scheduled as void tick() and setInterval)", () => {
  beforeEach(() => {
    closeDb();
    runMigrations(getDb());
  });
  afterEach(() => {
    mock.restoreAll();
    closeDb();
  });

  it("runWatchOnce resolves ok:false when the watermark read and the error write both throw", async () => {
    const errors = mock.method(console, "error", () => {});
    getDb().exec("DROP TABLE mint_gate_watch_state");
    let fetched = false;
    const result = await runWatchOnce(GATE, async () => { fetched = true; return streamPage([]); });
    assert.equal(result.ok, false);
    assert.equal(result.lastStateVersion, null);
    assert.match(result.error ?? "", /mint_gate_watch_state/);
    assert.equal(fetched, false, "no Gateway read without a watermark");
    assert.ok(errors.mock.calls.some((c) => /could not store the run error/.test(String(c.arguments[0]))));
    assert.ok(errors.mock.calls.some((c) => /run failed at state version unknown/.test(String(c.arguments[0]))));
  });

  it("runWatchOnce resolves ok:false and keeps the watermark when a page write throws", async () => {
    mock.method(console, "error", () => {});
    getDb().exec("DROP TABLE mint_gate_alerts");
    const result = await runWatchOnce(GATE, fakeGateway([streamPage([
      streamTx(100, "txid_rdx1thief", [gateMintEvent("first_grid_9", THIEF, "first_grid")]),
    ])]).fetchPage);
    assert.equal(result.ok, false);
    assert.equal(watchState().last_state_version, 0);
    assert.match(watchState().last_error, /mint_gate_alerts/);
  });

  it("the tick catches a run that throws, logs one line, and runs again next time", async () => {
    const errors = mock.method(console, "error", () => {});
    let calls = 0;
    const tick = makeWatchTick(GATE, async () => { calls++; throw new Error("SQLITE_BUSY: database is locked"); });
    await assert.doesNotReject(tick());
    await assert.doesNotReject(tick());
    assert.equal(calls, 2, "a failed run does not leave the tick stuck as running");
    assert.equal(errors.mock.calls.filter((c) => /\[mint-watch\] run threw: SQLITE_BUSY/.test(String(c.arguments[0]))).length, 2);
  });

  it("the tick does not overlap a run still in progress", async () => {
    let release!: () => void;
    let calls = 0;
    const tick = makeWatchTick(GATE, () => { calls++; return new Promise<void>((r) => { release = r; }); });
    const first = tick();
    await tick();
    assert.equal(calls, 1);
    release();
    await first;
  });
});

// ── M1: positive control (own mints seen, blind warning) ────────────────

describe("positive control: own gate mints seen, and a warning when the watcher is blind", () => {
  const KEYS = ["NFT_MINT_VIA_GATE", "NFT_MINT_GATE_COMPONENT", "NFT_MINT_OPERATOR_BADGE", "NFT_MINT_WATCH"] as const;
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  // Synthetic badge address: matches the shape check only.
  const BADGE = "resource_rdx1testoperatorbadge0000000000000000000000000000000000000000";
  let warns: ReturnType<typeof mock.method>;

  beforeEach(() => {
    closeDb();
    runMigrations(getDb());
    mock.method(console, "error", () => {});
    warns = mock.method(console, "warn", () => {});
    process.env.NFT_MINT_VIA_GATE = "1";
    process.env.NFT_MINT_GATE_COMPONENT = GATE;
    process.env.NFT_MINT_OPERATOR_BADGE = BADGE;
  });
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    mock.restoreAll();
    closeDb();
  });

  const now = () => Math.floor(Date.now() / 1000);
  /** First run: the watcher notes that the worker mints through this gate. */
  async function armGatePath() {
    await runWatchOnce(GATE, fakeGateway([streamPage([])]).fetchPage);
    getDb().prepare("UPDATE mint_gate_watch_state SET gate_path_since = ? WHERE gate = ?").run(now() - 3600, GATE);
  }

  it("healthy: counts the server's own gate mints and does not warn", async () => {
    await armGatePath();
    const a = queueRow("first_grid", { status: "minted", txHash: "txid_rdx1own1", mintedAt: now() - 600 });
    const b = queueRow("big_grid", { status: "minted", txHash: "txid_rdx1own2", mintedAt: now() - 500 });
    const result = await runWatchOnce(GATE, fakeGateway([streamPage([
      streamTx(100, "txid_rdx1own1", [gateMintEvent(`first_grid_${a.unlockId}`, PLAYER, "first_grid")]),
      streamTx(101, "txid_rdx1own2", [gateMintEvent(`big_grid_${b.unlockId}`, PLAYER, "big_grid")]),
    ])]).fetchPage);

    assert.equal(result.ok, true);
    assert.equal(result.ownMintsSeen, 2);
    assert.equal(result.blindWarning, null);
    assert.equal(watchState().own_mints_seen, 2);
    assert.equal(watchState().last_run_own_mints, 2);
    assert.equal(watchState().unmatched_own_mints, 0);
    assert.equal(watchState().blind_warning, null);
    assert.ok(!warns.mock.calls.some((c) => /WARN blind/.test(String(c.arguments[0]))));

    // A re-read of the same transactions is not counted twice.
    await runWatchOnce(GATE, fakeGateway([streamPage([
      streamTx(101, "txid_rdx1own2", [gateMintEvent(`big_grid_${b.unlockId}`, PLAYER, "big_grid")]),
    ])]).fetchPage);
    assert.equal(watchState().own_mints_seen, 2);
    assert.equal(watchState().last_run_own_mints, 0);
  });

  it("blind: the stream shows nothing the parser recognises, but the server minted through the gate", async () => {
    await armGatePath();
    const row = queueRow("first_grid", { status: "minted", txHash: "txid_rdx1own1", mintedAt: now() - 600 });
    // Same transaction, but the real event name differs from what the parser expects.
    const ev = gateMintEvent(`first_grid_${row.unlockId}`, PLAYER, "first_grid") as any;
    ev.name = "MintGateMintEvent";
    const result = await runWatchOnce(GATE, fakeGateway([streamPage([streamTx(100, "txid_rdx1own1", [ev])])]).fetchPage);

    assert.equal(result.ok, true);
    assert.deepEqual(alerts(), [], "no finding: on its own this looks like a quiet gate");
    assert.equal(result.ownMintsSeen, 0);
    assert.match(result.blindWarning ?? "", /1 mint\(s\).*txid_rdx1own1.*blind/);
    assert.equal(watchState().unmatched_own_mints, 1);
    assert.match(watchState().blind_warning, /txid_rdx1own1/);
    assert.ok(warns.mock.calls.some((c) => /\[mint-watch\] WARN blind: .*txid_rdx1own1/.test(String(c.arguments[0]))));

    process.env.NFT_MINT_WATCH = "1";
    const status = getMintWatchStatus();
    assert.ok(status.warnings.some((w) => /never seen/.test(w)));
  });

  it("an unrecorded_mint sighting counts as seen (no false blind warning from the tx_hash race)", async () => {
    await armGatePath();
    getDb().prepare("INSERT INTO transactions (intent_hash, purpose, status) VALUES (?, 'general', 'committed')").run("txid_rdx1race");
    // Watcher reads the mint before the worker wrote tx_hash…
    await runWatchOnce(GATE, fakeGateway([streamPage([
      streamTx(100, "txid_rdx1race", [gateMintEvent("first_grid_1", PLAYER, "first_grid")]),
    ])]).fetchPage);
    // …then the worker writes it.
    queueRow("first_grid", { status: "minted", txHash: "txid_rdx1race", mintedAt: now() - 600 });
    const result = await runWatchOnce(GATE, fakeGateway([streamPage([])]).fetchPage);
    assert.equal(result.blindWarning, null);
    assert.equal(watchState().unmatched_own_mints, 0);
  });

  it("N2: a mint first seen before the worker wrote tx_hash is in the \"own mints seen\" total once the queue row holds it", async () => {
    await armGatePath();
    getDb().prepare("INSERT INTO transactions (intent_hash, purpose, status) VALUES (?, 'general', 'committed')").run("txid_rdx1race");
    await runWatchOnce(GATE, fakeGateway([streamPage([
      streamTx(100, "txid_rdx1race", [gateMintEvent("first_grid_1", PLAYER, "first_grid")]),
    ])]).fetchPage);
    assert.equal(watchState().own_mints_seen, 0, "no queue row holds it yet");

    queueRow("first_grid", { status: "minted", txHash: "txid_rdx1race", mintedAt: now() - 600 });
    // The stream is past that transaction: the next run does not read it again.
    await runWatchOnce(GATE, fakeGateway([streamPage([])]).fetchPage);
    assert.equal(watchState().own_mints_seen, 1);
    assert.equal(watchState().last_run_own_mints, 0, "not first seen in this run");

    // A sighting whose hash no queue row holds stays out of the total.
    getDb().prepare("INSERT INTO transactions (intent_hash, purpose, status) VALUES (?, 'general', 'committed')").run("txid_rdx1race2");
    await runWatchOnce(GATE, fakeGateway([streamPage([
      streamTx(101, "txid_rdx1race2", [gateMintEvent("big_grid_2", PLAYER, "big_grid")]),
    ])]).fetchPage);
    assert.equal(watchState().own_mints_seen, 1);
  });

  /** Let the run that startMintWatch fires (not awaited) finish. */
  async function firstRunDone(calls: () => number, before: number) {
    for (let i = 0; i < 200 && (calls() === 0 || watchState()?.last_run_at === before); i++) {
      await new Promise((r) => setImmediate(r));
    }
  }

  it("N1: raw-badge mints made while the watcher was off do not raise a blind warning when it starts again", async () => {
    // Gate live with the watcher on.
    await armGatePath();
    assert.notEqual(watchState().gate_path_since, null);
    // Rollback to the raw badge with the watcher off: no run clears gate_path_since,
    // and the worker mints through the raw badge.
    queueRow("first_grid", { status: "minted", txHash: "txid_rdx1rawbadge1", mintedAt: now() - 900 });
    queueRow("big_grid", { status: "minted", txHash: "txid_rdx1rawbadge2", mintedAt: now() - 600 });
    getDb().prepare("UPDATE mint_gate_watch_state SET last_run_at = 1 WHERE gate = ?").run(GATE);

    // Gate re-enabled, server restarted with the watcher on. The gate shows no new mints.
    process.env.NFT_MINT_WATCH = "1";
    mock.method(console, "log", () => {});
    const fetched = mock.method(globalThis, "fetch", async () => new Response(JSON.stringify(streamPage([]))));
    const timer = startMintWatch();
    assert.ok(timer);
    clearInterval(timer);
    await firstRunDone(() => fetched.mock.callCount(), 1);

    const st = watchState();
    assert.equal(st.last_error, null);
    assert.notEqual(st.caught_up_at, null, "the run read to the end of the stream");
    assert.equal(st.unmatched_own_mints, 0);
    assert.equal(st.blind_warning, null);
    assert.ok(!warns.mock.calls.some((c) => /WARN blind/.test(String(c.arguments[0]))));
    assert.deepEqual(getMintWatchStatus().warnings, []);
    assert.ok(st.gate_path_since >= now() - 5, "the gate path is counted from this start, not from before the rollback");
  });

  it("N1: starting the watcher does not throw when its state cannot be written", () => {
    getDb().exec("DROP TABLE mint_gate_watch_state");
    process.env.NFT_MINT_WATCH = "1";
    mock.method(console, "log", () => {});
    mock.method(globalThis, "fetch", async () => new Response(JSON.stringify(streamPage([]))));
    const timer = startMintWatch();
    assert.ok(timer);
    clearInterval(timer);
  });

  it("does not judge rows minted inside the grace window, before the gate path, or when the run did not reach the end", async () => {
    await armGatePath();
    const since = watchState().gate_path_since as number;
    queueRow("first_grid", { status: "minted", txHash: "txid_rdx1recent", mintedAt: now() - Math.floor(BLIND_GRACE_S / 2) });
    queueRow("big_grid", { status: "minted", txHash: "txid_rdx1rawbadge", mintedAt: since - 10 });
    let result = await runWatchOnce(GATE, fakeGateway([streamPage([])]).fetchPage);
    assert.equal(result.blindWarning, null);

    // A run that stops at the page cap has not read to the end: no blind check from it.
    getDb().prepare("UPDATE mint_gate_watch_state SET caught_up_at = NULL WHERE gate = ?").run(GATE);
    queueRow("full_board", { status: "minted", txHash: "txid_rdx1old", mintedAt: now() - 600 });
    const pages = Array.from({ length: 20 }, (_, i) => streamPage([streamTx(1000 + i, `txid_rdx1other${i}`, [])], `c${i + 1}`));
    result = await runWatchOnce(GATE, fakeGateway(pages).fetchPage);
    assert.equal(result.ok, true);
    assert.equal(watchState().caught_up_at, null);
    assert.equal(result.blindWarning, null);
  });

  it("does not check at all while the worker does not mint through this gate", async () => {
    delete process.env.NFT_MINT_VIA_GATE;
    queueRow("first_grid", { status: "minted", txHash: "txid_rdx1rawbadge", mintedAt: now() - 600 });
    await runWatchOnce(GATE, fakeGateway([streamPage([])]).fetchPage);
    const result = await runWatchOnce(GATE, fakeGateway([streamPage([])]).fetchPage);
    assert.equal(watchState().gate_path_since, null);
    assert.equal(result.blindWarning, null);
  });
});

describe("watchWarnings (admin panel red state)", () => {
  const I = 300_000;
  it("is empty for a recent ok run", () => {
    assert.deepEqual(watchWarnings({ last_ok_at: 1000, last_error: null, blind_warning: null }, I, 1000 + 600), []);
  });
  it("flags a failed run, a stale last ok run, no finished run, and a blind warning", () => {
    assert.match(watchWarnings({ last_ok_at: 1000, last_error: "Gateway 503", blind_warning: null }, I, 1001)[0], /503/);
    assert.match(watchWarnings({ last_ok_at: 1000, last_error: null, blind_warning: null }, I, 1000 + 901)[0], /3 intervals/);
    assert.match(watchWarnings({ last_ok_at: null, last_error: null, blind_warning: null }, I, 1000)[0], /no run has finished/);
    assert.match(watchWarnings({ last_ok_at: 1000, last_error: null, blind_warning: "x never seen" }, I, 1001)[0], /never seen/);
    assert.deepEqual(watchWarnings(null, I, 1000), ["no run yet"]);
  });
});

// ── Config and admin status ─────────────────────────────────────────────

describe("getWatchConfig / getMintWatchStatus", () => {
  const KEYS = ["NFT_MINT_WATCH", "NFT_MINT_GATE_COMPONENT", "NFT_MINT_WATCH_INTERVAL_SECONDS"] as const;
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  beforeEach(() => {
    closeDb();
    runMigrations(getDb());
  });
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    mock.restoreAll();
    closeDb();
  });

  it("is off unless NFT_MINT_WATCH is 1 or true", () => {
    for (const v of [undefined, "", "0", "false"]) {
      if (v === undefined) delete process.env.NFT_MINT_WATCH;
      else process.env.NFT_MINT_WATCH = v;
      assert.deepEqual(getWatchConfig(), { mode: "off" });
    }
    process.env.NFT_MINT_WATCH = "on";
    assert.equal(getWatchConfig().mode, "misconfigured");
  });

  it("needs a gate component on this network and a sane interval", () => {
    process.env.NFT_MINT_WATCH = "1";
    delete process.env.NFT_MINT_GATE_COMPONENT;
    assert.equal(getWatchConfig().mode, "misconfigured");
    process.env.NFT_MINT_GATE_COMPONENT = "component_tdx_2_1cq9z0p42ndk4ckvpha3tu3g7h2fr4k373htcmfl4d6zvgjl8s028wv";
    assert.equal(getWatchConfig().mode, "misconfigured", "stokenet gate on a mainnet server");

    process.env.NFT_MINT_GATE_COMPONENT = GATE;
    assert.deepEqual(getWatchConfig(), { mode: "on", gate: GATE, intervalMs: DEFAULT_WATCH_INTERVAL_S * 1000 });
    process.env.NFT_MINT_WATCH_INTERVAL_SECONDS = "10";
    assert.equal(getWatchConfig().mode, "misconfigured");
    process.env.NFT_MINT_WATCH_INTERVAL_SECONDS = "120";
    assert.deepEqual(getWatchConfig(), { mode: "on", gate: GATE, intervalMs: 120_000 });
  });

  it("admin status says off when off, and counts findings when on", async () => {
    delete process.env.NFT_MINT_WATCH;
    assert.equal(getMintWatchStatus().mode, "off");

    process.env.NFT_MINT_WATCH = "true";
    process.env.NFT_MINT_GATE_COMPONENT = GATE;
    mock.method(console, "error", () => {});
    await runWatchOnce(GATE, fakeGateway([streamPage([
      streamTx(100, "txid_rdx1thief", [gateMintEvent("first_grid_9", THIEF, "first_grid")]),
    ])]).fetchPage);

    const status = getMintWatchStatus();
    assert.equal(status.mode, "on");
    assert.deepEqual(status.counts, { unknown_mint: 1, unrecorded_mint: 0, preclaimed_row: 0 });
    assert.equal((status.state as any).last_state_version, 100);
    assert.equal(status.recent.length, 1);
  });
});

// ── nft-minter last_error ───────────────────────────────────────────────

describe("failureText (nft_mint_queue.last_error)", () => {
  it("keeps the engine's error message, not the leading ledger_state", () => {
    const status = {
      ledger_state: { network: "mainnet", state_version: 123456789, proposer_round_timestamp: "2026-12-01T10:00:00.000Z", epoch: 180000, round: 812 },
      status: "CommittedFailure",
      intent_status: "CommittedFailure",
      error_message: `${"x".repeat(400)} PanicMessage("MintGate: local id already minted @ src/lib.rs:322")`,
    };
    const text = failureText(status, JSON.stringify(status));
    assert.ok(text.length <= 200);
    assert.match(text, /^CommittedFailure: …/);
    assert.match(text, /local id already minted/);
  });

  it("falls back to a known payload's message, then to the whole JSON", () => {
    const viaPayload = { status: "Rejected", known_payloads: [{ error_message: "MintGate: daily cap reached" }] };
    assert.equal(failureText(viaPayload, JSON.stringify(viaPayload)), "Rejected: MintGate: daily cap reached");
    const none = { status: "Timeout" };
    assert.equal(failureText(none, JSON.stringify(none)), JSON.stringify(none));
  });
});
