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
