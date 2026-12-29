/**
 * Migrations 021 (mint on request) and 022 (level table), run against rows
 * that existed before them: every earlier migration is applied, fixture rows
 * are written, and only then are 021 and 022 applied.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import Database from "better-sqlite3";
import { getLevel } from "../../../game/levels";

const DIR = path.join(__dirname, "..");
const FILES = fs.readdirSync(DIR).filter((f) => f.endsWith(".sql")).sort();
const ADDR = "account_rdx128uxu4mkjgen9wxcl5a7lpyu4kcec6vkhsnj4u0kfrv4v6jvk9u5mw";

function dbBefore(first: string): Database.Database {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  for (const file of FILES) {
    if (file >= first) break;
    db.exec(fs.readFileSync(path.join(DIR, file), "utf-8"));
  }
  return db;
}

const apply = (db: Database.Database, file: string) =>
  db.transaction(() => db.exec(fs.readFileSync(path.join(DIR, file), "utf-8")))();

describe("migration 021: mints wait for a request", () => {
  it("marks every waiting mint skipped, keeps minted and in-flight rows, and keeps ids", () => {
    const db = dbBefore("021");
    db.prepare("INSERT INTO players (radix_address) VALUES (?)").run(ADDR);
    const rows: Array<[string, string, number]> = [
      ["first_grid", "minted", 1],
      ["score_100", "pending", 0],
      ["dice_novice", "failed", 3],
      ["ten_grids", "pending", 0],
      ["five_grids", "failed", 1],
      ["score_200", "minting", 1],
    ];
    for (const [key, status, attempts] of rows) {
      const unlock = db
        .prepare("INSERT INTO nft_unlocks (radix_address, nft_key, nft_name, rarity, unlocked_via) VALUES (?, ?, ?, 'common', 'test')")
        .run(ADDR, key, key);
      db.prepare(
        "INSERT INTO nft_mint_queue (nft_unlock_id, radix_address, nft_key, nft_name, rarity, status, attempts, tx_hash, last_error) VALUES (?, ?, ?, ?, 'common', ?, ?, ?, ?)"
      ).run(unlock.lastInsertRowid, ADDR, key, key, status, attempts, status === "minted" ? "txid_x" : null, status === "failed" ? "boom" : null);
    }
    const kept = "SELECT id, nft_unlock_id, nft_key, attempts, tx_hash, last_error, created_at FROM nft_mint_queue ORDER BY id";
    const before = db.prepare(kept).all();

    apply(db, "021_mint_on_request.sql");

    const after = db.prepare("SELECT nft_key, status FROM nft_mint_queue ORDER BY id").all() as Array<{ nft_key: string; status: string }>;
    assert.deepEqual(after.map((r) => [r.nft_key, r.status]), [
      ["first_grid", "minted"],
      ["score_100", "skipped"],
      ["dice_novice", "skipped"],
      ["ten_grids", "skipped"],
      ["five_grids", "skipped"],
      ["score_200", "minting"],
    ]);
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS n FROM nft_mint_queue WHERE status = 'failed'").get() as { n: number }).n,
      0,
      "a retired kind is skipped, not failed"
    );
    assert.deepEqual(db.prepare(kept).all(), before, "nothing but the status changes");
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS n FROM nft_mint_queue WHERE requested_at IS NOT NULL").get() as { n: number }).n,
      0
    );
    db.close();
  });

  it("the rebuilt table accepts 'skipped', still refuses an unknown status, and keeps counting ids up", () => {
    const db = dbBefore("021");
    db.prepare("INSERT INTO players (radix_address) VALUES (?)").run(ADDR);
    const unlock = db
      .prepare("INSERT INTO nft_unlocks (radix_address, nft_key, nft_name, rarity, unlocked_via) VALUES (?, 'first_grid', 'First Grid', 'common', 'test')")
      .run(ADDR).lastInsertRowid;
    const insert = "INSERT INTO nft_mint_queue (nft_unlock_id, radix_address, nft_key, nft_name, rarity, status) VALUES (?, ?, 'first_grid', 'First Grid', 'common', ?)";
    assert.throws(() => db.prepare(insert).run(unlock, ADDR, "skipped"), /CHECK/);
    const firstId = Number(db.prepare(insert).run(unlock, ADDR, "minted").lastInsertRowid);

    apply(db, "021_mint_on_request.sql");

    const nextId = Number(db.prepare(insert).run(unlock, ADDR, "skipped").lastInsertRowid);
    assert.ok(nextId > firstId);
    assert.throws(() => db.prepare(insert).run(unlock, ADDR, "bogus"), /CHECK/);
    const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'nft_mint_queue'").all() as Array<{ name: string }>).map((r) => r.name);
    assert.ok(indexes.includes("idx_nft_mint_queue_status"));
    assert.ok(indexes.includes("idx_nft_mint_queue_address"));
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'nft_mint_queue_021'").get() as { n: number }).n,
      0
    );
    db.close();
  });
});

describe("migration 022: stored levels follow the new table", () => {
  it("recomputes level from XP for every player and changes nothing else", () => {
    const db = dbBefore("022");
    const xps = [0, 1999, 2000, 6000, 14999, 15000, 29999, 30000, 50000, 75000, 125000, 200000, 300000, 499999, 500000, 900000];
    xps.forEach((xp, i) =>
      db.prepare("INSERT INTO players (radix_address, xp, level, meme_balance) VALUES (?, ?, 10, 7)").run(`guest_level_${i}`, xp)
    );

    apply(db, "022_level_table.sql");

    const rows = db.prepare("SELECT xp, level, meme_balance FROM players ORDER BY xp").all() as Array<{ xp: number; level: number; meme_balance: number }>;
    for (const row of rows) {
      assert.equal(row.level, getLevel(row.xp).level, `xp ${row.xp}`);
      assert.equal(row.meme_balance, 7);
    }
    // The old table read 6,000 XP as level 3; it is level 2 now.
    assert.equal(rows.find((r) => r.xp === 6000)!.level, 2);
    db.close();
  });
});
