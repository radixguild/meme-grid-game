/**
 * The page keeps display copies of numbers the server owns: the level table,
 * the level-up rolls and the dice. These tests fail when a copy drifts from the
 * server's own table, which is how the page once showed a 300,000 XP top level
 * and a board price ten times the real one.
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { DICE_ODDS, LEVELS, LEVEL_UP_ROLLS } from "../game-config";
import { LEVELS as SERVER_LEVELS, LEVEL_UP_ROLLS as SERVER_LEVEL_UP_ROLLS } from "../../../server/src/game/levels";
import { DICE_LABELS, DICE_WEIGHTS } from "../../../server/src/game/dice";

describe("page copies of server tables", () => {
  test("the level table matches the server's", () => {
    assert.deepEqual(
      LEVELS.map((l) => ({ level: l.level, name: l.name, xp: l.xp })),
      SERVER_LEVELS.map((l) => ({ level: l.level, name: l.name, xp: l.xp })),
    );
  });

  test("the level-up rolls match the server's: only level 2 pays, and it pays 25", () => {
    assert.deepEqual(LEVEL_UP_ROLLS, SERVER_LEVEL_UP_ROLLS);
    assert.deepEqual(SERVER_LEVEL_UP_ROLLS, { 2: 25 });
  });

  test("the dice chances and bonus XP match the server's", () => {
    assert.deepEqual(
      DICE_ODDS,
      DICE_WEIGHTS.map((d) => ({ value: d.value, chance: d.weight, bonusXp: DICE_LABELS[d.value].bonusXp })),
    );
  });

  test("the dice chances add up to 100", () => {
    assert.equal(DICE_ODDS.reduce((n, d) => n + d.chance, 0), 100);
  });
});
