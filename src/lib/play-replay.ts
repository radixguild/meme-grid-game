// The replay of a "Play my rolls" batch. The server has already played every
// roll in one transaction; the page only redraws the board one step at a time.

import type { Board, PlayStep } from "./types";

/** The whole replay never runs longer than this, however many steps it has. */
export const REPLAY_MAX_MS = 4500;
const REPLAY_STEP_MAX_MS = 70;
const REPLAY_STEP_MIN_MS = 16;

/** Milliseconds each step stays on screen: slower for a few steps, faster for many. */
export function replayStepMs(steps: number): number {
  if (steps <= 0) return 0;
  return Math.max(REPLAY_STEP_MIN_MS, Math.min(REPLAY_STEP_MAX_MS, REPLAY_MAX_MS / steps));
}

/** The board as it stood after one more step of the batch. The input is not changed. */
export function applyPlayStep(board: Board, step: PlayStep): Board {
  const grid = board.grid.map((row) => row.slice());
  const cell = grid[step.row]?.[step.col];
  if (cell) {
    grid[step.row][step.col] = {
      ...cell,
      hits: step.hits,
      completed: step.completed,
      type: step.type ?? cell.type,
      // A finished square has met its threshold, whatever the page knew before.
      threshold: step.completed ? step.hits : cell.threshold,
    };
  }
  return {
    ...board,
    grid,
    cells_completed: step.cells_completed,
    score: board.score + step.score,
    rolls_used: board.rolls_used + 1,
  };
}

/** The most rolls one "Play my rolls" call plays. A copy of MAX_PLAY_ROLLS in
 *  server/src/game/economy.ts (pinned by a test); the server enforces it. */
export const PLAY_MAX_ROLLS = 128;

/**
 * The words on the "Play my rolls" button. The number is what the player holds
 * now (ROLLS plus refunded rolls, up to one call's limit); a batch can play more
 * than that when it earns a refunded roll on the way. With no roll to play and a
 * wild card in hand, the button says what it will actually play.
 */
export function playButtonLabel(rolls: number, extraTurns: number, wildCards: number): string {
  const held = Math.min(Math.max(0, rolls) + Math.max(0, extraTurns), PLAY_MAX_ROLLS);
  if (held === 0 && wildCards > 0) {
    return wildCards === 1 ? "Play my wild card" : `Play my wild cards (${wildCards})`;
  }
  return `Play my rolls (${held})`;
}
