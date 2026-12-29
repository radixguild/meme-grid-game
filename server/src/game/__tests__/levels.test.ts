import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { LEVELS, getLevel, getNextLevelXp } from "../levels";

describe("level table", () => {
  it("level 2 stays at 2,000 XP; levels 3 to 10 are 15k, 30k, 50k, 75k, 125k, 200k, 300k, 500k", () => {
    assert.deepEqual(
      LEVELS.map((l) => [l.level, l.xp]),
      [
        [1, 0],
        [2, 2000],
        [3, 15000],
        [4, 30000],
        [5, 50000],
        [6, 75000],
        [7, 125000],
        [8, 200000],
        [9, 300000],
        [10, 500000],
      ]
    );
  });

  it("a level starts exactly at its threshold", () => {
    for (const level of LEVELS) {
      assert.equal(getLevel(level.xp).level, level.level);
      if (level.xp > 0) assert.equal(getLevel(level.xp - 1).level, level.level - 1);
    }
  });

  it("one finished board (about 7,000 XP with awards) reads level 2, not 3", () => {
    assert.equal(getLevel(6878).level, 2);
    assert.equal(getNextLevelXp(6878), 15000);
  });

  it("level 10 has no next level", () => {
    assert.equal(getNextLevelXp(500000), null);
  });
});
