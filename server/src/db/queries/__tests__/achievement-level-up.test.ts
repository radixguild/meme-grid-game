process.env.DB_PATH = ":memory:";

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { getDb, closeDb } from "../../connection";
import { runMigrations } from "../../migrations/runner";
import { checkAndAwardAchievements } from "../achievements";
import { getPlayer, payLevelUpBonus } from "../players";

const STATS = { grids_completed: 1, best_score: 500, total_rolls: 100, level: 1, board_score: 500 };

const levelRefs = (address: string) =>
  (getDb()
    .prepare("SELECT source_ref AS r FROM roll_credits WHERE radix_address = ? AND source = 'level_up' ORDER BY id")
    .all(address) as Array<{ r: string }>).map((x) => x.r);

describe("level-up bonus on achievement XP", () => {
  before(() => runMigrations(getDb()));
  after(() => closeDb());

  it("pays each level an achievement award crosses, once", () => {
    const address = "guest_achievelevel";
    getDb().prepare("INSERT INTO players (radix_address, xp) VALUES (?, 1999)").run(address);

    checkAndAwardAchievements(address, STATS);
    const player = getPlayer(address)!;
    assert.equal(player.level, 2, "fixture must cross level 2 and no further");
    assert.deepEqual(levelRefs(address), ["level:2"]);
    assert.equal(player.meme_balance, 25);

    checkAndAwardAchievements(address, STATS);
    assert.equal(getPlayer(address)!.meme_balance, player.meme_balance);
  });

  it("pays level 2 when one award crosses it on the way to a higher level", () => {
    const address = "guest_twolevels";
    getDb().prepare("INSERT INTO players (radix_address) VALUES (?)").run(address);
    payLevelUpBonus(address, 1, 3);
    assert.deepEqual(levelRefs(address), ["level:2"]);
    assert.equal(getPlayer(address)!.meme_balance, 25);
  });

  it("pays nothing for a crossing that starts at level 2 or above", () => {
    const address = "guest_highlevels";
    getDb().prepare("INSERT INTO players (radix_address) VALUES (?)").run(address);
    payLevelUpBonus(address, 2, 10);
    assert.deepEqual(levelRefs(address), []);
    assert.equal(getPlayer(address)!.meme_balance, 0);
  });
});
