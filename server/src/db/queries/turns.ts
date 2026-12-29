// One turn on a board: a dice roll, or a wild card. The roll route, the wild
// route and "Play my rolls" all go through here, so one tap and ninety taps
// follow the same rules.

import { getDb } from "../connection";
import { getActiveBoard, updateBoard, recordRoll, countCompletedBoards, type Board } from "./boards";
import {
  updatePlayerAfterRoll,
  updatePlayerBoardComplete,
  getPlayerWithLevelInfo,
  getPityCounter,
} from "./players";
import { checkAndAwardAchievements } from "./achievements";
import { addPowerUp } from "./powerups";
import { processRoll, processWild, type RollOutcome } from "../../game/engine";
import { validateRoll } from "../../game/state-machine";
import { rollForDrop, checkMilestone } from "../../game/powerup-drops";
import { checkMilestoneRewards, type RewardDrop } from "../../game/rewards";
import { ROLL_COST } from "../../game/economy";
import { GRID_SIZE, type Cell } from "../../game/grid";
import type { NftDef } from "../../game/nfts";

type PlayerInfo = NonNullable<ReturnType<typeof getPlayerWithLevelInfo>>;

export interface LevelUp {
  new_level: number;
  level_name: string;
  level_emoji: string;
}

export interface TurnResult {
  outcome: RollOutcome;
  board: Board;
  player: PlayerInfo;
  achievements: NftDef[];
  power_up_drops: Array<{ type: string; reason: string }>;
  reward_drops: RewardDrop[];
  leveled_up: LevelUp | null;
}

/** A finished board: stats, achievements, and the fixed coin gifts for this board count. */
function settleFinishedBoard(address: string, board: Board): { achievements: NftDef[]; rewards: RewardDrop[] } {
  const player = getPlayerWithLevelInfo(address)!;
  updatePlayerBoardComplete(address, board.score);
  const gridsCompleted = countCompletedBoards(address);
  const achievements = checkAndAwardAchievements(address, {
    grids_completed: gridsCompleted,
    best_score: Math.max(player.best_score, board.score),
    total_rolls: player.total_rolls,
    level: player.level,
    board_id: board.id,
    board_score: board.score,
  });
  return { achievements, rewards: checkMilestoneRewards(address, gridsCompleted, board.id) };
}

function levelUp(before: number, player: PlayerInfo): LevelUp | null {
  return player.level > before
    ? { new_level: player.level, level_name: player.level_name, level_emoji: player.level_emoji }
    : null;
}

/** Throws the same messages the roll route always has. */
function rollOnceInTransaction(address: string): TurnResult {
  const db = getDb();
  const board = getActiveBoard(address);
  validateRoll((board?.status as any) ?? null);

  const player = getPlayerWithLevelInfo(address)!;
  const oldLevel = player.level;
  const useExtra = board!.extra_turns > 0;
  const cost = useExtra ? 0 : ROLL_COST;

  if (!useExtra && player.meme_balance < ROLL_COST) {
    throw new Error(`Not enough ROLLS. Need ${ROLL_COST}, have ${player.meme_balance}.`);
  }

  const pityCounter = getPityCounter(address);
  const magnetActive = (board!.magnet_remaining ?? 0) > 0;
  const outcome = processRoll(board!.grid, pityCounter, magnetActive);

  board!.score += outcome.scoreChange;
  board!.rolls_used += 1;
  if (useExtra) board!.extra_turns -= 1;
  if (outcome.extraTurn) board!.extra_turns += 1;
  if (outcome.wildCardEarned) board!.wild_cards += 1;
  if (outcome.cellCompleted) board!.cells_completed += 1;
  if (outcome.boardCompleted) board!.status = "completed";
  board!.lines_completed = (board!.lines_completed || 0) + outcome.lines.length;
  board!.patterns_completed = (board!.patterns_completed || 0) + outcome.patterns.length;

  // Decrement active power-up counters
  if (board!.xray_remaining > 0) board!.xray_remaining -= 1;
  if (board!.magnet_remaining > 0) board!.magnet_remaining -= 1;

  updateBoard(board!);

  const specialEffect = outcome.extraTurn ? "extra_turn" : outcome.wildCardEarned ? "wild_card" : null;
  recordRoll(
    board!.id, address, outcome.cellRow, outcome.cellCol, outcome.cellType,
    outcome.oldHits, outcome.newHits, outcome.cellCompleted, outcome.scoreChange,
    outcome.xpEarned, specialEffect, useExtra
  );

  const newPity = outcome.cellCompleted ? 0 : pityCounter + 1;
  updatePlayerAfterRoll(address, outcome.xpEarned, cost);
  db.prepare("UPDATE players SET pity_counter = ? WHERE radix_address = ?").run(newPity, address);

  let achievements: NftDef[] = [];
  let rewards: RewardDrop[] = [];
  if (outcome.boardCompleted) {
    ({ achievements, rewards } = settleFinishedBoard(address, board!));
  }

  // Power-up drops on cell completion
  const powerUpDrops: Array<{ type: string; reason: string }> = [];
  if (outcome.cellCompleted) {
    const randomDrop = rollForDrop();
    if (randomDrop) {
      addPowerUp(address, randomDrop.type);
      powerUpDrops.push(randomDrop);
    }
    const milestone = checkMilestone(board!.cells_completed);
    if (milestone) {
      addPowerUp(address, milestone.type);
      powerUpDrops.push(milestone);
    }
  }

  const updatedPlayer = getPlayerWithLevelInfo(address)!;
  return {
    outcome,
    board: getActiveBoard(address) ?? { ...board!, status: "completed" },
    player: updatedPlayer,
    achievements,
    power_up_drops: powerUpDrops,
    reward_drops: rewards,
    leveled_up: levelUp(oldLevel, updatedPlayer),
  };
}

function wildOnceInTransaction(address: string, row: unknown, col: unknown): TurnResult {
  const board = getActiveBoard(address);
  if (!board || board.status !== "active") {
    throw new Error("No active board");
  }
  if (board.wild_cards <= 0) {
    throw new Error("No wild cards available");
  }
  const rowNum = parseInt(String(row), 10);
  const colNum = parseInt(String(col), 10);
  if (
    isNaN(rowNum) || isNaN(colNum) ||
    rowNum < 0 || rowNum >= GRID_SIZE ||
    colNum < 0 || colNum >= GRID_SIZE
  ) {
    throw new Error("Invalid cell coordinates");
  }

  const oldLevel = getPlayerWithLevelInfo(address)!.level;

  // Wild card = targeted cell completion
  const outcome = processWild(board.grid, rowNum, colNum);

  board.wild_cards -= 1;
  board.score += outcome.scoreChange;
  board.rolls_used += 1;
  if (outcome.cellCompleted) board.cells_completed += 1;
  if (outcome.extraTurn) board.extra_turns += 1;
  if (outcome.wildCardEarned) board.wild_cards += 1;
  if (outcome.boardCompleted) board.status = "completed";
  board.lines_completed = (board.lines_completed || 0) + outcome.lines.length;
  board.patterns_completed = (board.patterns_completed || 0) + outcome.patterns.length;

  updateBoard(board);

  recordRoll(
    board.id, address, outcome.cellRow, outcome.cellCol, outcome.cellType,
    outcome.oldHits, outcome.newHits, outcome.cellCompleted, outcome.scoreChange,
    outcome.xpEarned, "wild_free_roll", false
  );

  updatePlayerAfterRoll(address, outcome.xpEarned, 0);

  // A board finished on a wild card is still a finished board.
  let achievements: NftDef[] = [];
  let rewards: RewardDrop[] = [];
  if (outcome.boardCompleted) {
    ({ achievements, rewards } = settleFinishedBoard(address, board));
  }

  const updatedPlayer = getPlayerWithLevelInfo(address)!;
  return {
    outcome: { ...outcome, message: `Free roll (wild card)! ${outcome.message}` },
    board: getActiveBoard(address) ?? { ...board, status: "completed" },
    player: updatedPlayer,
    achievements,
    // A wild card completes a square without a power-up drop, as it always has.
    power_up_drops: [],
    reward_drops: rewards,
    leveled_up: levelUp(oldLevel, updatedPlayer),
  };
}

/** One dice roll, in its own transaction (a savepoint when one is already open). */
export function rollOnce(address: string): TurnResult {
  return getDb().transaction(() => rollOnceInTransaction(address))();
}

/** One wild card on the chosen square, in its own transaction. */
export function wildOnce(address: string, row: unknown, col: unknown): TurnResult {
  return getDb().transaction(() => wildOnceInTransaction(address, row, col))();
}

// ── "Play my rolls" ─────────────────────────────────────────────────────

/** A board takes at most 128 hits (64 squares, 2 hits each), so no call needs more. */
export const MAX_PLAY_ROLLS = 128;

/**
 * Where "Play my rolls" puts a wild card: the unfinished square that still
 * needs the most hits, first in reading order on a tie. A wild card completes
 * a square whatever it needs, so this saves the most rolls.
 */
export function pickWildTarget(grid: Cell[][]): { row: number; col: number } | null {
  let best: { row: number; col: number; need: number } | null = null;
  for (let row = 0; row < grid.length; row++) {
    for (let col = 0; col < grid[row].length; col++) {
      const cell = grid[row][col];
      if (cell.completed) continue;
      const need = cell.threshold - cell.hits;
      if (!best || need > best.need) best = { row, col, need };
    }
  }
  return best && { row: best.row, col: best.col };
}

/** One step of a played batch, small enough to send ninety of. */
export interface PlayStep {
  kind: "roll" | "wild";
  row: number;
  col: number;
  dice: number;
  hits: number;
  completed: boolean;
  /** The square's type once it is finished; null while it is still hidden. */
  type: string | null;
  score: number;
  xp: number;
  cells_completed: number;
}

export type PlayStopReason = "board_complete" | "out_of_rolls" | "limit";

export interface PlayResult {
  steps: PlayStep[];
  summary: {
    rolls_played: number;
    wild_cards_played: number;
    rolls_spent: number;
    squares_completed: number;
    score_gained: number;
    xp_gained: number;
    lines: number;
    patterns: number;
    board_completed: boolean;
    stopped: PlayStopReason;
  };
  board: Board;
  player: PlayerInfo;
  achievements: NftDef[];
  power_up_drops: Array<{ type: string; reason: string }>;
  reward_drops: RewardDrop[];
  leveled_up: LevelUp | null;
}

/**
 * Play up to `maxRolls` dice rolls on the active board in ONE transaction.
 *
 * Each roll is the same `rollOnce` a tap makes. A wild card is played as soon
 * as the board holds one, on `pickWildTarget`'s square, and does not count
 * toward `maxRolls` (it costs no roll). Power-ups in the inventory are not
 * used. Stops when the board is finished, the player has no roll left, or
 * `maxRolls` is reached. If anything throws, nothing is kept.
 */
export function playRolls(address: string, maxRolls: number): PlayResult {
  if (!Number.isInteger(maxRolls) || maxRolls < 1 || maxRolls > MAX_PLAY_ROLLS) {
    throw new Error(`max_rolls must be a whole number from 1 to ${MAX_PLAY_ROLLS}`);
  }

  return getDb().transaction((): PlayResult => {
    const start = getActiveBoard(address);
    validateRoll((start?.status as any) ?? null);
    const startPlayer = getPlayerWithLevelInfo(address)!;

    const steps: PlayStep[] = [];
    const achievements: NftDef[] = [];
    const powerUpDrops: Array<{ type: string; reason: string }> = [];
    const rewardDrops: RewardDrop[] = [];
    let rolls = 0;
    let wilds = 0;
    let lines = 0;
    let patterns = 0;
    let stopped: PlayStopReason = "limit";
    let last: TurnResult | null = null;

    for (;;) {
      const board: Board = last?.board ?? start!;
      if (board.status !== "active") {
        stopped = "board_complete";
        break;
      }

      let turn: TurnResult;
      let kind: PlayStep["kind"];
      const wildTarget = board.wild_cards > 0 ? pickWildTarget(board.grid) : null;
      if (wildTarget) {
        turn = wildOnce(address, wildTarget.row, wildTarget.col);
        kind = "wild";
        wilds++;
      } else {
        if (rolls >= maxRolls) {
          stopped = "limit";
          break;
        }
        const balance = last?.player.meme_balance ?? startPlayer.meme_balance;
        if (board.extra_turns <= 0 && balance < ROLL_COST) {
          stopped = "out_of_rolls";
          break;
        }
        turn = rollOnce(address);
        kind = "roll";
        rolls++;
      }

      const o = turn.outcome;
      steps.push({
        kind,
        row: o.cellRow,
        col: o.cellCol,
        dice: o.dice.value,
        hits: o.newHits,
        completed: o.cellCompleted,
        type: o.cellCompleted ? o.cellType : null,
        score: o.scoreChange,
        xp: o.xpEarned,
        cells_completed: turn.board.cells_completed,
      });
      lines += o.lines.length;
      patterns += o.patterns.length;
      achievements.push(...turn.achievements);
      powerUpDrops.push(...turn.power_up_drops);
      rewardDrops.push(...turn.reward_drops);
      last = turn;
    }

    if (!last) {
      // Nothing could be played: say why, as the roll route would.
      throw new Error(`Not enough ROLLS. Need ${ROLL_COST}, have ${startPlayer.meme_balance}.`);
    }

    const player = last.player;
    return {
      steps,
      summary: {
        rolls_played: rolls,
        wild_cards_played: wilds,
        rolls_spent: player.total_meme_spent - startPlayer.total_meme_spent,
        squares_completed: last.board.cells_completed - start!.cells_completed,
        score_gained: last.board.score - start!.score,
        xp_gained: player.xp - startPlayer.xp,
        lines,
        patterns,
        board_completed: last.board.status === "completed",
        stopped,
      },
      board: last.board,
      player,
      achievements,
      power_up_drops: powerUpDrops,
      reward_drops: rewardDrops,
      leveled_up: levelUp(startPlayer.level, player),
    };
  })();
}
