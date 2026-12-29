/**
 * The replay of a "Play my rolls" batch: the page redraws the board one step
 * at a time from the steps the server sent.
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { REPLAY_MAX_MS, applyPlayStep, replayStepMs } from "../play-replay";
import type { Board, Cell, PlayStep } from "../types";

function emptyBoard(): Board {
  const grid: Cell[][] = Array.from({ length: 8 }, () =>
    Array.from({ length: 8 }, () => ({ type: null, hits: 0, threshold: null, completed: false })),
  );
  return {
    id: 1, radix_address: "guest", grid, score: 10, rolls_used: 3, extra_turns: 0, wild_cards: 0,
    status: "active", cells_completed: 2, lines_completed: 0, patterns_completed: 0,
    xray_remaining: 0, magnet_remaining: 0, created_at: 0, completed_at: null,
  };
}

const step = (over: Partial<PlayStep>): PlayStep => ({
  kind: "roll", row: 0, col: 0, dice: 1, hits: 1, completed: false, type: null, score: 0, xp: 1, cells_completed: 2, ...over,
});

describe("applyPlayStep", () => {
  test("a hit that does not finish the square keeps it hidden", () => {
    const next = applyPlayStep(emptyBoard(), step({ row: 2, col: 5, hits: 1 }));
    assert.deepEqual(next.grid[2][5], { type: null, hits: 1, threshold: null, completed: false });
    assert.equal(next.rolls_used, 4);
    assert.equal(next.cells_completed, 2);
  });

  test("a finishing step shows the type and counts the square", () => {
    const next = applyPlayStep(emptyBoard(), step({ row: 7, col: 7, hits: 2, completed: true, type: "otter", score: 15, cells_completed: 3 }));
    assert.deepEqual(next.grid[7][7], { type: "otter", hits: 2, threshold: 2, completed: true });
    assert.equal(next.score, 25);
    assert.equal(next.cells_completed, 3);
  });

  test("the board it was given is not changed", () => {
    const before = emptyBoard();
    applyPlayStep(before, step({ row: 0, col: 0, hits: 1, completed: true, type: "moon", score: 50, cells_completed: 3 }));
    assert.deepEqual(before, emptyBoard());
  });

  test("a step outside the grid changes no square and does not throw", () => {
    const next = applyPlayStep(emptyBoard(), step({ row: 9, col: 0 }));
    assert.deepEqual(next.grid, emptyBoard().grid);
  });
});

describe("replayStepMs", () => {
  test("the whole replay stays within the cap for a full board of steps", () => {
    for (const n of [1, 10, 64, 90, 128, 140]) {
      assert.ok(replayStepMs(n) * n <= REPLAY_MAX_MS + 1, `${n} steps`);
    }
  });

  test("a few steps are slow enough to see, and none means no wait", () => {
    assert.equal(replayStepMs(3), 70);
    assert.equal(replayStepMs(0), 0);
  });
});
