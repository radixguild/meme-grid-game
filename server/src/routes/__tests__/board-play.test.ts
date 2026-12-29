/**
 * "Play my rolls": POST /api/game/:address/board/play.
 *
 * The first test is the Phase 1 pass line, end to end on the real engine: a 90
 * roll grant finishes a board in one request; nothing is queued for the wallet;
 * the level reads 2; the payout sheet prints a manifest for what is owed.
 */
process.env.DB_PATH = ":memory:";
process.env.RADIX_NETWORK = "mainnet";
process.env.ADMIN_TOKEN = "test-admin-token";

import { describe, it, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { NetworkId } from "@radixdlt/radix-engine-toolkit";
import type { createApp as CreateApp } from "../../app";
import { getDb, closeDb } from "../../db/connection";
import { runMigrations } from "../../db/migrations/runner";
import { issueSession } from "../../auth/session";
import { listOwedRewards, listTokenResources } from "../../db/queries/admin-rewards";
import { getActiveBoard } from "../../db/queries/boards";
import { pickWildTarget, MAX_PLAY_ROLLS } from "../../db/queries/turns";
import { buildPayoutSheet } from "../../services/payout";
import { generateGrid, type Cell } from "../../game/grid";
import { MAINNET_ACCOUNTS } from "../../__tests__/fixtures/addresses";

const ADDR = MAINNET_ACCOUNTS[0];
const PRIZE = MAINNET_ACCOUNTS[3];
const DAN_RESOURCE = "resource_rdx1tknxxxxxxxxxradxrdxxxxxxxxx009923554798xxxxxxxxxradxrd";

let baseUrl = "";
let server: ReturnType<ReturnType<typeof CreateApp>["listen"]>;
let ip = 0;
let posts = 0;

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  ip++;
  if (method === "POST") posts++;
  const res = await fetch(`${baseUrl}/api${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      "x-forwarded-for": `10.3.${ip >> 8}.${ip & 255}`,
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}

const admin = { "x-admin-token": "test-admin-token" };
let auth: Record<string, string> = {};

const playerRow = (address = ADDR) =>
  getDb().prepare("SELECT * FROM players WHERE radix_address = ?").get(address) as any;

const setBalance = (n: number, address = ADDR) =>
  getDb().prepare("UPDATE players SET meme_balance = ? WHERE radix_address = ?").run(n, address);

/** Sign in, take the free start, and open a board. */
async function startBoard() {
  auth = { authorization: `Bearer ${issueSession({ radix_address: ADDR }).token}` };
  assert.equal((await call("GET", `/game/${ADDR}`, undefined, auth)).status, 200);
  assert.equal((await call("POST", `/game/${ADDR}/board/new`, {}, auth)).status, 200);
}

const play = (body: unknown = {}) => call("POST", `/game/${ADDR}/board/play`, body, auth);

describe("Play my rolls", () => {
  before(async () => {
    runMigrations(getDb());
    const { createApp } = await import("../../app");
    server = createApp().listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  beforeEach(() => {
    const db = getDb();
    db.pragma("foreign_keys = OFF");
    db.exec(
      "DELETE FROM reward_history; DELETE FROM reward_config; DELETE FROM vault_balances; DELETE FROM nft_mint_queue; DELETE FROM nft_unlocks; DELETE FROM achievements; DELETE FROM powerups; DELETE FROM rolls; DELETE FROM boards; DELETE FROM xp_credits; DELETE FROM roll_credits; DELETE FROM starting_balance_grants; DELETE FROM auth_sessions; DELETE FROM players;"
    );
    db.pragma("foreign_keys = ON");
    posts = 0;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDb();
  });

  it("a 90 roll grant finishes a board in one request; nothing is minted unasked; level reads 2; the sheet prints what is owed", async () => {
    // A fixed gift for the first finished board, as the operator would load it.
    const db = getDb();
    db.prepare("INSERT INTO vault_balances (token_name, token_resource, total_deposited) VALUES ('DAN', ?, 1000)").run(DAN_RESOURCE);
    db.prepare("INSERT INTO reward_config (token_name, trigger_type, milestone_config) VALUES ('DAN', 'milestone', ?)").run(
      JSON.stringify([{ boards: 1, amount: 100 }])
    );

    // The welcome grant, by the admin route; then the first visit adds the free 15.
    const grant = await call("POST", `/admin/players/${ADDR}/rolls`, { rolls: 90, task_ref: "guild:1:worker" }, admin);
    assert.deepEqual(grant.body, { ok: true, applied: true });
    await startBoard();
    assert.equal(playerRow().meme_balance, 105);

    posts = 0;
    const res = await play();
    assert.equal(res.status, 200);
    assert.equal(posts, 1, "one request, under the 60 POSTs a minute per-IP limit");

    const { summary, steps } = res.body;
    assert.equal(summary.board_completed, true);
    assert.equal(summary.stopped, "board_complete");
    assert.equal(summary.squares_completed, 64);
    assert.equal(steps.length, summary.rolls_played + summary.wild_cards_played);
    assert.ok(summary.rolls_played <= MAX_PLAY_ROLLS);
    assert.equal(steps[steps.length - 1].cells_completed, 64);
    assert.equal(res.body.board.status, "completed");
    assert.equal(getActiveBoard(ADDR), null);

    // The level reads 2: level 2 paid its 25 rolls on the way, level 3 is 15,000 XP away.
    const player = playerRow();
    assert.equal(player.level, 2);
    assert.equal(res.body.player.level, 2);
    assert.equal(res.body.leveled_up.new_level, 2);
    assert.equal(player.total_boards, 1);
    const credits = db
      .prepare("SELECT source, source_ref, amount FROM roll_credits WHERE radix_address = ? ORDER BY id")
      .all(ADDR) as Array<{ source: string; source_ref: string; amount: number }>;
    assert.deepEqual(
      credits.map((c) => [c.source, c.amount]).sort(),
      [["free_start", 15], ["guild_task", 90], ["level_up", 25]].sort()
    );
    // Every roll is accounted for: 130 in, `rolls_spent` out.
    assert.equal(player.meme_balance, 130 - summary.rolls_spent);
    assert.ok(player.meme_balance >= 0);

    // Nothing lands in the wallet unasked.
    assert.ok(res.body.achievements.some((a: any) => a.key === "first_grid"));
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM nft_mint_queue").get() as { n: number }).n, 0);

    // The fixed gift is owed, and the payout sheet prints a manifest for it.
    assert.deepEqual(res.body.reward_drops, [
      { token_name: "DAN", amount: 100, trigger_type: "milestone", trigger_detail: "1 boards" },
    ]);
    const sheet = await buildPayoutSheet({
      owed: listOwedRewards(),
      resources: listTokenResources(),
      prizeAccount: PRIZE,
      networkId: NetworkId.Mainnet,
    });
    assert.equal(sheet.lines.length, 1);
    assert.deepEqual(
      { to: sheet.lines[0].address, amount: sheet.lines[0].amount, coin: sheet.lines[0].token_name },
      { to: ADDR, amount: "100", coin: "DAN" }
    );
    assert.ok(sheet.manifest.includes(`Address("${ADDR}")\n  "try_deposit_or_refund"`));
  });

  it("no coin is ever drawn: a finished board with no fixed gift loaded owes nothing, even with an old lucky-drop row", async () => {
    const db = getDb();
    db.prepare("INSERT INTO vault_balances (token_name, token_resource, total_deposited) VALUES ('DAN', ?, 1000)").run(DAN_RESOURCE);
    db.prepare(
      "INSERT INTO reward_config (token_name, trigger_type, drop_chance, drop_min, drop_max) VALUES ('DAN', 'lucky_drop', 1, 5, 5)"
    ).run();
    await startBoard();
    setBalance(200);
    const res = await play();
    assert.equal(res.body.summary.board_completed, true);
    assert.deepEqual(res.body.reward_drops, []);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM reward_history").get() as { n: number }).n, 0);
  });

  it("stops when the rolls run out, and the board is where the same rolls by hand would leave it", async () => {
    await startBoard();
    assert.equal(playerRow().meme_balance, 15);
    const res = await play();
    assert.equal(res.status, 200);
    assert.equal(res.body.summary.stopped, "out_of_rolls");
    assert.equal(res.body.summary.board_completed, false);
    assert.equal(res.body.summary.rolls_spent, 15);
    assert.equal(playerRow().meme_balance, 0);

    const board = getActiveBoard(ADDR)!;
    assert.equal(board.wild_cards, 0, "wild cards are played, not left over");
    assert.equal(board.extra_turns, 0, "refunded rolls are played too");
    assert.equal(board.rolls_used, res.body.steps.length);
    assert.equal(board.cells_completed, res.body.summary.squares_completed);
    const hits = board.grid.flat().reduce((n, c) => n + c.hits, 0);
    assert.ok(hits >= res.body.summary.rolls_played, "every dice roll added a hit");

    // The audit trail has one row per step.
    const audit = getDb().prepare("SELECT COUNT(*) AS n FROM rolls WHERE radix_address = ?").get(ADDR) as { n: number };
    assert.equal(audit.n, res.body.steps.length);

    // Nothing left to play.
    const empty = await play();
    assert.equal(empty.status, 400);
    assert.match(empty.body.error, /Not enough ROLLS/);
  });

  it("is one transaction: a failure part-way through keeps none of the batch", async () => {
    await startBoard();
    setBalance(40);
    const db = getDb();
    const before = {
      player: playerRow(),
      board: db.prepare("SELECT * FROM boards WHERE radix_address = ?").get(ADDR),
    };
    // The fifth step of the batch fails inside the database.
    db.exec(
      `CREATE TEMP TRIGGER fail_fifth_step BEFORE INSERT ON rolls
       WHEN (SELECT COUNT(*) FROM rolls) >= 4
       BEGIN SELECT RAISE(ABORT, 'test: the fifth step fails'); END;`
    );
    try {
      const res = await play();
      assert.ok(res.status >= 400, `the request fails (got ${res.status})`);
      assert.equal(res.body.ok, false);
    } finally {
      db.exec("DROP TRIGGER fail_fifth_step");
    }
    assert.deepEqual(db.prepare("SELECT COUNT(*) AS n FROM rolls").get(), { n: 0 }, "no step of the batch is kept");
    assert.deepEqual(playerRow(), before.player, "no roll was spent, no XP kept");
    assert.deepEqual(db.prepare("SELECT * FROM boards WHERE radix_address = ?").get(ADDR), before.board);

    // With the fault gone the same request plays.
    const ok = await play({ max_rolls: 5 });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.summary.rolls_played, 5);
  });

  it("plays at most max_rolls dice rolls", async () => {
    await startBoard();
    setBalance(100);
    const res = await play({ max_rolls: 5 });
    assert.equal(res.body.summary.rolls_played, 5);
    assert.equal(res.body.summary.stopped, "limit");
    assert.ok(res.body.summary.rolls_spent <= 5);
    assert.equal(playerRow().meme_balance, 100 - res.body.summary.rolls_spent);
  });

  it("refuses a bad max_rolls and changes nothing", async () => {
    await startBoard();
    for (const max_rolls of [0, -1, 1.5, "10", MAX_PLAY_ROLLS + 1]) {
      const res = await play({ max_rolls });
      assert.equal(res.status, 400, String(max_rolls));
    }
    assert.equal(playerRow().meme_balance, 15);
    assert.equal(getActiveBoard(ADDR)!.rolls_used, 0);
  });

  it("hides the type of a square that is not finished, in every step", async () => {
    await startBoard();
    const res = await play();
    for (const step of res.body.steps) {
      assert.equal(step.type === null, !step.completed, JSON.stringify(step));
    }
    for (const cell of res.body.board.grid.flat()) {
      if (!cell.completed) assert.equal(cell.type, null);
    }
  });

  it("leaves power-ups alone", async () => {
    await startBoard();
    setBalance(60);
    getDb().prepare("INSERT INTO powerups (radix_address, powerup_type, quantity) VALUES (?, 'row_bomb', 3)").run(ADDR);
    // Thirty rolls cannot finish 64 squares, so the board is still active below.
    // (With every roll played, the level 2 bonus sometimes carried the batch to
    // the end of the board, and there was no active board left to read.)
    const res = await play({ max_rolls: 30 });
    assert.equal(res.body.summary.board_completed, false);
    const bombs = getDb()
      .prepare("SELECT quantity FROM powerups WHERE radix_address = ? AND powerup_type = 'row_bomb'")
      .get(ADDR) as { quantity: number };
    assert.ok(bombs.quantity >= 3, "none was spent");
    const earned = res.body.power_up_drops.length;
    const held = getDb().prepare("SELECT SUM(quantity) AS n FROM powerups WHERE radix_address = ?").get(ADDR) as { n: number };
    assert.equal(held.n, 3 + earned, "the inventory only grew, by what the board handed out");
    const board = getActiveBoard(ADDR)!;
    assert.equal(board.magnet_remaining, 0);
    assert.equal(board.xray_remaining, 0);
  });

  it("needs the same sign-in as a single roll, and an active board", async () => {
    await startBoard();
    const noSession = await call("POST", `/game/${ADDR}/board/play`, {});
    assert.equal(noSession.status, 401);
    const other = { authorization: `Bearer ${issueSession({ radix_address: MAINNET_ACCOUNTS[1] }).token}` };
    assert.equal((await call("POST", `/game/${ADDR}/board/play`, {}, other)).status, 403);
    assert.equal(getActiveBoard(ADDR)!.rolls_used, 0);

    await call("POST", `/game/${ADDR}/board/abandon`, {}, auth);
    const noBoard = await play();
    assert.equal(noBoard.status, 400);
  });

  it("a guest can use it too", async () => {
    const made = await call("POST", "/guest/new", {});
    const guest = made.body.guest_id;
    assert.equal((await call("GET", `/game/${guest}`)).status, 200);
    assert.equal((await call("POST", `/game/${guest}/board/new`, {})).status, 200);
    const res = await call("POST", `/game/${guest}/board/play`, {});
    assert.equal(res.status, 200);
    assert.equal(res.body.summary.stopped, "out_of_rolls");
  });
});

describe("pickWildTarget", () => {
  const cell = (hits: number, threshold: number, completed = false): Cell => ({ type: "normal", hits, threshold, completed });
  const gridOf = (cells: Cell[]): Cell[][] => [cells];

  it("picks the unfinished square that still needs the most hits", () => {
    assert.deepEqual(pickWildTarget(gridOf([cell(1, 2), cell(0, 1), cell(0, 2), cell(2, 2, true)])), { row: 0, col: 2 });
  });

  it("takes the first in reading order on a tie", () => {
    assert.deepEqual(pickWildTarget([[cell(1, 2), cell(0, 1)], [cell(0, 1), cell(1, 2)]]), { row: 0, col: 0 });
  });

  it("never picks a finished square, and returns null on a finished board", () => {
    assert.deepEqual(pickWildTarget(gridOf([cell(2, 2, true), cell(1, 2)])), { row: 0, col: 1 });
    assert.equal(pickWildTarget(gridOf([cell(1, 1, true)])), null);
  });

  it("always finds a target on a fresh board", () => {
    const target = pickWildTarget(generateGrid(7))!;
    assert.equal(generateGrid(7)[target.row][target.col].threshold, 2);
  });
});
