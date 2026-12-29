import { Router } from "express";
import { validateAddress, parseLimit } from "../middleware/validate";
import { requireAuth } from "../middleware/require-auth";
import { getPlayer, getOrCreatePlayer, updatePlayerAfterRoll, getPlayerWithLevelInfo, creditStartingBalanceOnce } from "../db/queries/players";
import { getActiveBoard, createBoard, createDailyBoardOnce, getDailyBoardForDate, updateBoard, countCompletedBoards, getBoardHistory } from "../db/queries/boards";
import { rollOnce, wildOnce, playRolls, MAX_PLAY_ROLLS } from "../db/queries/turns";
import { generateGrid, getDailySeed, todayUtcDate } from "../game/grid";
import { validateNewBoard } from "../game/state-machine";
import { getDb } from "../db/connection";

import { BOARD_COST, FREE_STARTING_BALANCE } from "../game/economy";
import { recordCreditOnly } from "../db/queries/roll-credits";
import { isOnChainAddress } from "../middleware/validate";
import { hashIp } from "../auth/guest-id";
import { accountQuotaFor, recordStartingBalanceGrant } from "../db/queries/starting-balance-grants";
import { redactBoard } from "../game/redact";

const router = Router();

// GET /api/game/:address — full game state
// Credits free starting balance on first visit (idempotent via DB flag).
// required-for-wallets: this route funds the free starting balance on first
// visit, so a real `account_…` address needs a proven ROLA session — see
// docs/PROJECT-STATE.md items 3 and 14. A guest id is untouched: it never
// holds a ROLA session and keeps working through the legacy-style fallback.
router.get("/game/:address", validateAddress, requireAuth({ mode: "required-for-wallets" }), (req, res) => {
  const { address } = req.params;

  // ── Meter the free starting balance for wallet addresses ──────────────
  // A Radix account address is self-asserted: validateAddress proves the
  // checksum is real, but nobody proves OWNERSHIP while ROLA_AUTH_MODE is
  // `legacy`. Someone generating keypairs offline can derive unlimited valid
  // addresses, so the checksum alone does not bound the giveaway — this does.
  // See docs/PROJECT-STATE.md item 14.
  //
  // Scoped to first-time funding and to `account_` addresses only:
  //   * an established player is never gated, whatever their network is doing
  //   * guests are already metered upstream at POST /api/guest/new, and
  //     charging them here too would spend from two budgets for one identity
  const existing = getPlayer(address);
  const needsFunding = !existing || existing.starting_balance_credited === 0;
  const meterThisAddress = needsFunding && isOnChainAddress(address);
  const ipHash = meterThisAddress ? hashIp(req.ip || "unknown") : null;

  if (ipHash) {
    const quota = accountQuotaFor(ipHash);
    if (quota.remaining <= 0) {
      // 429, not 403: a rate, not a permission. Existing accounts are unaffected,
      // so say that — the reader is most likely a real person on a shared network.
      res.status(429).json({
        ok: false,
        error:
          `This network has already had ${quota.quota} new accounts funded today. ` +
          `Accounts that have already played are unaffected — try again tomorrow.`,
        code: "starting_balance_quota",
        quota: quota.quota,
      });
      return;
    }
  }

  getOrCreatePlayer(address);
  // creditStartingBalanceOnce is already idempotent via its own DB flag; it stays
  // the gate. The ledger row is recorded only when it actually credited, so the
  // free-start giveaway shows up in the source breakdown alongside purchases.
  if (creditStartingBalanceOnce(address, FREE_STARTING_BALANCE)) {
    recordCreditOnly({
      address,
      amount: FREE_STARTING_BALANCE,
      source: "free_start",
      sourceRef: address, // one free start per address, ever
      note: "Phase 1 free starting balance",
    });
    // Only after the credit actually landed — recording a grant that never
    // happened would spend the IP's quota for nothing.
    if (ipHash) recordStartingBalanceGrant(address, ipHash);
  }

  const playerInfo = getPlayerWithLevelInfo(address);
  const board = getActiveBoard(address);
  const gridsCompleted = countCompletedBoards(address);

  res.json({
    ok: true,
    player: playerInfo,
    board: board ? redactBoard(board) : null,
    grids_completed: gridsCompleted,
  });
});

// GET /api/game/:address/history — board history
router.get("/game/:address/history", validateAddress, requireAuth(), (req, res) => {
  const { address } = req.params;
  const limit = parseLimit(req.query.limit, 10, 50);
  const boards = getBoardHistory(address, limit);
  // Strip full grid data — just return stats
  const history = boards.map(({ grid, ...rest }) => rest);
  res.json({ ok: true, history });
});

// POST /api/game/:address/board/new — create new board (transactional)
// Body: { daily?: boolean } — when true, the board is generated from today's
// UTC-date seed (game/grid.ts::getDailySeed) instead of the CSPRNG, so
// every player who starts a Daily Challenge board on the same day gets the
// identical grid. Omitted/false is unchanged: a fresh random grid.
//
// Once-per-day-per-account guard (operator ruling 2026-08-13): an account
// (guest_* included — validateAddress accepts both) may create at most one
// `{daily: true}` board per UTC day. A repeat attempt the same day is
// idempotent — it returns the board already created today instead of erroring
// or minting a second row of the same (deterministic) layout, which would let
// a player replay a board whose cell types they already know. Enforced by the
// DB unique index in migration 014 (see queries/boards.ts::createDailyBoardOnce);
// the pre-check below just avoids charging BOARD_COST on the expected path.
router.post("/game/:address/board/new", validateAddress, requireAuth({ mode: "required-for-wallets" }), (req, res) => {
  const { address } = req.params;
  const isDaily = req.body?.daily === true;
  const db = getDb();

  try {
    const result = db.transaction(() => {
      getOrCreatePlayer(address);
      const currentPlayer = getPlayerWithLevelInfo(address)!;
      const todayUtc = isDaily ? todayUtcDate() : null;

      if (isDaily) {
        const existingToday = getDailyBoardForDate(address, todayUtc!);
        if (existingToday) {
          return { board: existingToday, player: currentPlayer, alreadyExisted: true };
        }
      }

      const activeBoard = getActiveBoard(address);
      validateNewBoard(activeBoard?.status as any ?? null);

      if (currentPlayer.meme_balance < BOARD_COST) {
        throw new Error(`Not enough ROLLS. Need ${BOARD_COST}, have ${currentPlayer.meme_balance}.`);
      }

      const grid = isDaily ? generateGrid(getDailySeed(todayUtc!)) : generateGrid();

      if (isDaily) {
        // Charge only AFTER a confirmed insert — if this loses a race against a
        // concurrent request for the same account+day (createDailyBoardOnce's
        // INSERT hits the unique index), nothing was ever spent, so there is
        // nothing to refund.
        const dailyResult = createDailyBoardOnce(address, grid, todayUtc!);
        if (!dailyResult.created) {
          return { board: dailyResult.board, player: currentPlayer, alreadyExisted: true };
        }
        updatePlayerAfterRoll(address, 0, BOARD_COST);
        return { board: dailyResult.board, player: getPlayerWithLevelInfo(address), alreadyExisted: false };
      }

      updatePlayerAfterRoll(address, 0, BOARD_COST);
      const board = createBoard(address, grid);
      return { board, player: getPlayerWithLevelInfo(address), alreadyExisted: false };
    })();

    res.json({
      ok: true,
      board: redactBoard(result.board),
      player: result.player,
      message: result.alreadyExisted
        ? "You already started today's Daily Challenge — here's your board."
        : isDaily
          // BOARD_COST is 0, so "0 ROLLS spent" is both noise and slightly alarming.
          // Kept conditional rather than hardcoded free, so the wording follows the
          // number if a board ever costs something again.
          ? `Daily Challenge board created!${BOARD_COST > 0 ? ` ${BOARD_COST} ROLLS spent.` : ""}`
          : `New board created!${BOARD_COST > 0 ? ` ${BOARD_COST} ROLLS spent.` : ""}`,
    });
  } catch (err: any) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// POST /api/game/:address/board/roll — execute a roll (transactional)
router.post("/game/:address/board/roll", validateAddress, requireAuth({ mode: "required-for-wallets" }), (req, res) => {
  const { address } = req.params;

  try {
    const result = rollOnce(address);
    res.json({ ok: true, ...result, board: redactBoard(result.board) });
  } catch (err: any) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// POST /api/game/:address/board/wild — use wild card to complete a targeted cell
router.post("/game/:address/board/wild", validateAddress, requireAuth({ mode: "required-for-wallets" }), (req, res) => {
  const { address } = req.params;
  const { row, col } = req.body;

  try {
    const { outcome, board, player, achievements, reward_drops } = wildOnce(address, row, col);
    res.json({ ok: true, outcome, board: redactBoard(board), player, achievements, reward_drops });
  } catch (err: any) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// POST /api/game/:address/board/play — "Play my rolls": body { max_rolls? }.
// Plays up to max_rolls dice rolls (default and most: MAX_PLAY_ROLLS) in one
// transaction and returns every step plus a summary. One request, because the
// per-IP limit is 60 POSTs a minute (middleware/rate-limit.ts) and a full board
// is about 90 rolls. Same auth as a single roll.
router.post("/game/:address/board/play", validateAddress, requireAuth({ mode: "required-for-wallets" }), (req, res) => {
  const { address } = req.params;
  const maxRolls = req.body?.max_rolls ?? MAX_PLAY_ROLLS;

  try {
    const result = playRolls(address, maxRolls);
    res.json({ ok: true, ...result, board: redactBoard(result.board) });
  } catch (err: any) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// POST /api/game/:address/board/abandon
// required-for-wallets, like board/new and roll: abandoning destroys a live
// board (no refund, and a daily board cannot be restarted that UTC day), so it
// needs proof of ownership. On the bare requireAuth() it fell back to the env
// default `legacy`, which trusts the URL — anyone holding a leaderboard address
// could abandon that player's board (MG-2, 2026-10-06). Guests are unaffected.
router.post("/game/:address/board/abandon", validateAddress, requireAuth({ mode: "required-for-wallets" }), (req, res) => {
  const { address } = req.params;

  try {
    const db = getDb();
    db.transaction(() => {
      const board = getActiveBoard(address);
      if (!board || board.status !== "active") {
        throw new Error("No active board to abandon");
      }
      board.status = "abandoned";
      updateBoard(board);
    })();

    res.json({
      ok: true,
      message: "Board abandoned. No refund.",
      player: getPlayerWithLevelInfo(address),
    });
  } catch (err: any) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

export default router;
