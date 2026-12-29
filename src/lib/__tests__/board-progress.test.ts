/**
 * The treat track and the four quarters shown on the board. The treat counts
 * are a display copy of the server's power-up milestones, so they are pinned
 * against the server function that pays them.
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  BOARD_SQUARES,
  QUARTERS,
  TREATS,
  nextTreat,
  quarterStatus,
  quartersComplete,
  treatLine,
} from "../board-progress";
import { checkMilestone } from "../../../server/src/game/powerup-drops";
import { POWER_UPS } from "../../../server/src/game/powerups";

describe("treat track", () => {
  test("treats sit exactly where the server pays a power-up", () => {
    const serverCounts: number[] = [];
    for (let n = 1; n <= BOARD_SQUARES; n++) {
      if (checkMilestone(n)) serverCounts.push(n);
    }
    assert.deepEqual(TREATS.map((t) => t.at), serverCounts);
    assert.deepEqual(serverCounts, [8, 16, 24, 32, 48, 56]);
  });

  test("each treat is named as the power-up the server gives there", () => {
    for (const treat of TREATS) {
      const drop = checkMilestone(treat.at);
      assert.ok(drop, `the server pays at ${treat.at}`);
      assert.equal(treat.name, POWER_UPS[drop.type].name, `treat at ${treat.at}`);
    }
  });

  test("next treat counts down to the nearest one ahead", () => {
    assert.deepEqual(nextTreat(0), { next: TREATS[0], squaresToGo: 8 });
    assert.deepEqual(nextTreat(7), { next: TREATS[0], squaresToGo: 1 });
    // Landing on a treat moves on to the one after it.
    assert.deepEqual(nextTreat(8), { next: TREATS[1], squaresToGo: 8 });
    assert.deepEqual(nextTreat(33), { next: TREATS[4], squaresToGo: 15 });
  });

  test("after the last treat there is none, and the line says what is left", () => {
    assert.deepEqual(nextTreat(56), { next: null, squaresToGo: 0 });
    assert.equal(treatLine(60), "All treats collected. 4 squares to the full picture.");
    assert.equal(treatLine(63), "All treats collected. 1 square to the full picture.");
    assert.equal(treatLine(64), "Full picture uncovered.");
  });

  test("the line names the treat and uses the singular for one square", () => {
    assert.equal(treatLine(4), "Next treat in 4 squares: 🔍 X-Ray");
    assert.equal(treatLine(15), "Next treat in 1 square: 🔄 Re-Roll");
  });
});

describe("quarters", () => {
  test("four quarters cover the 64 squares with no gap", () => {
    assert.equal(QUARTERS.length, 4);
    assert.equal(QUARTERS[0].from, 0);
    assert.equal(QUARTERS[3].to, BOARD_SQUARES);
    for (let i = 1; i < QUARTERS.length; i++) assert.equal(QUARTERS[i].from, QUARTERS[i - 1].to);
    assert.equal(new Set(QUARTERS.map((q) => q.name)).size, 4);
  });

  test("squares fill the quarters in order", () => {
    const at20 = quarterStatus(20);
    assert.deepEqual(at20.map((q) => q.done), [16, 4, 0, 0]);
    assert.deepEqual(at20.map((q) => q.complete), [true, false, false, false]);
    assert.deepEqual(at20.map((q) => q.current), [false, true, false, false]);
  });

  test("a quarter completes on its sixteenth square", () => {
    assert.equal(quartersComplete(15), 0);
    assert.equal(quartersComplete(16), 1);
    assert.equal(quartersComplete(47), 2);
    assert.equal(quartersComplete(64), 4);
  });

  test("a finished board has no current quarter, and odd counts are clamped", () => {
    assert.ok(quarterStatus(64).every((q) => q.complete && !q.current));
    assert.deepEqual(quarterStatus(-3).map((q) => q.done), [0, 0, 0, 0]);
    assert.deepEqual(quarterStatus(99).map((q) => q.done), [16, 16, 16, 16]);
  });
});
