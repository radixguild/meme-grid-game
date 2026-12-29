process.env.DB_PATH = ":memory:";
process.env.RADIX_NETWORK = "mainnet";
process.env.NFT_MINT_DAILY_CAP = "10";

import { describe, it, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { createApp as CreateApp } from "../../app";
import { getDb, closeDb } from "../../db/connection";
import { runMigrations } from "../../db/migrations/runner";
import { issueSession } from "../../auth/session";
import { checkAndAwardAchievements } from "../../db/queries/achievements";
import { claimNextMint, queueNftMint, MINT_REASK_SECONDS } from "../../services/nft-minter";
import { WALLET_COLLECTIBLE_KEYS, OBTAINABLE_NFTS } from "../../game/nfts";
import { MAINNET_ACCOUNTS } from "../../__tests__/fixtures/addresses";

const ADDR = MAINNET_ACCOUNTS[0];
const OTHER = MAINNET_ACCOUNTS[1];
const GUEST = "guest_abcdefgh1234";

// Far past every threshold: unlocks all 13 obtainable achievements.
const MAXED = { grids_completed: 1000, best_score: 1000, total_rolls: 1000, level: 10, board_id: 1, board_score: 1000 };

let baseUrl = "";
let server: ReturnType<ReturnType<typeof CreateApp>["listen"]>;
let ip = 0;

async function call(method: string, path: string, body?: unknown, token?: string) {
  ip++;
  const res = await fetch(`${baseUrl}/api${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      "x-forwarded-for": `10.2.${ip >> 8}.${ip & 255}`,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}

const queue = () =>
  getDb().prepare("SELECT nft_key, radix_address, status, attempts, requested_at FROM nft_mint_queue ORDER BY id").all() as Array<{
    nft_key: string; radix_address: string; status: string; attempts: number; requested_at: number | null;
  }>;

function unlockAll(address: string) {
  getDb().prepare("INSERT OR IGNORE INTO players (radix_address) VALUES (?)").run(address);
  return checkAndAwardAchievements(address, MAXED);
}

const mint = (address: string, nft_key: unknown, token?: string) =>
  call("POST", `/nfts/${address}/mint`, { nft_key }, token);

describe("collectibles reach a wallet only on request", () => {
  before(async () => {
    runMigrations(getDb());
    const { createApp } = await import("../../app");
    server = createApp().listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  beforeEach(() => {
    const db = getDb();
    db.pragma("foreign_keys = OFF");
    db.exec(
      "DELETE FROM nft_mint_queue; DELETE FROM nft_mint_daily_count; DELETE FROM nft_unlocks; DELETE FROM achievements; DELETE FROM xp_credits; DELETE FROM roll_credits; DELETE FROM auth_sessions; DELETE FROM players;"
    );
    db.pragma("foreign_keys = ON");
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDb();
  });

  it("only first_grid and ten_grids are wallet collectibles", async () => {
    assert.deepEqual([...WALLET_COLLECTIBLE_KEYS], ["first_grid", "ten_grids"]);
    const { body } = await call("GET", "/nfts/catalog");
    assert.deepEqual(
      body.catalog.filter((n: any) => n.wallet_collectible).map((n: any) => n.key),
      ["first_grid", "ten_grids"]
    );
    assert.deepEqual(body.wallet_collectible_keys, ["first_grid", "ten_grids"]);
  });

  it("unlocking every achievement with a wallet address queues no mint at all", () => {
    const awarded = unlockAll(ADDR);
    assert.equal(awarded.length, OBTAINABLE_NFTS.length);
    assert.deepEqual(queue(), []);
    assert.equal(claimNextMint(), null);
  });

  it("the unlock list says which entries can be minted and that none has been asked for", async () => {
    unlockAll(ADDR);
    const { body } = await call("GET", `/nfts/${ADDR}`);
    assert.equal(body.nfts.length, 13);
    assert.deepEqual(
      body.nfts.filter((n: any) => n.wallet_collectible).map((n: any) => n.nft_key).sort(),
      ["first_grid", "ten_grids"]
    );
    assert.ok(body.nfts.every((n: any) => n.mint_status === null && n.minted_on_chain === 0));
  });

  it("needs a wallet sign-in: no session 401, another wallet's session 403, a guest 400", async () => {
    unlockAll(ADDR);
    unlockAll(GUEST);
    assert.equal((await mint(ADDR, "first_grid")).status, 401);
    const other = issueSession({ radix_address: OTHER }).token;
    assert.equal((await mint(ADDR, "first_grid", other)).status, 403);
    const guest = await mint(GUEST, "first_grid");
    assert.equal(guest.status, 400);
    assert.equal(guest.body.code, "no_wallet");
    assert.deepEqual(queue(), []);
  });

  it("queues the asked-for collectible once, for the wallet that asked", async () => {
    unlockAll(ADDR);
    const token = issueSession({ radix_address: ADDR }).token;

    const first = await mint(ADDR, "first_grid", token);
    assert.equal(first.status, 200);
    assert.deepEqual(
      { ok: first.body.ok, status: first.body.status, already: first.body.already, cap: first.body.daily_cap },
      { ok: true, status: "queued", already: false, cap: 10 }
    );
    const again = await mint(ADDR, "first_grid", token);
    assert.deepEqual({ status: again.body.status, already: again.body.already }, { status: "queued", already: true });

    const rows = queue();
    assert.equal(rows.length, 1);
    assert.deepEqual(
      { key: rows[0].nft_key, address: rows[0].radix_address, status: rows[0].status },
      { key: "first_grid", address: ADDR, status: "pending" }
    );
    assert.ok(rows[0].requested_at);

    const { body } = await call("GET", `/nfts/${ADDR}`);
    assert.equal(body.nfts.find((n: any) => n.nft_key === "first_grid").mint_status, "pending");
    assert.equal(body.nfts.find((n: any) => n.nft_key === "ten_grids").mint_status, null);
  });

  it("refuses every other achievement, and one the player has not unlocked", async () => {
    unlockAll(ADDR);
    const token = issueSession({ radix_address: ADDR }).token;
    for (const nft of OBTAINABLE_NFTS) {
      if ((WALLET_COLLECTIBLE_KEYS as readonly string[]).includes(nft.key)) continue;
      const res = await mint(ADDR, nft.key, token);
      assert.equal(res.status, 400, nft.key);
      assert.equal(res.body.code, "not_collectible", nft.key);
    }
    assert.equal((await mint(ADDR, 5, token)).status, 400);
    assert.equal((await mint(ADDR, "no_such_key", token)).body.code, "not_collectible");

    getDb().prepare("INSERT INTO players (radix_address) VALUES (?)").run(OTHER);
    const otherToken = issueSession({ radix_address: OTHER }).token;
    const locked = await mint(OTHER, "ten_grids", otherToken);
    assert.equal(locked.status, 409);
    assert.equal(locked.body.code, "not_unlocked");
    assert.deepEqual(queue(), []);
  });

  it("the queue itself refuses a retired kind, and the worker never claims one", () => {
    unlockAll(ADDR);
    const db = getDb();
    const unlock = db
      .prepare("SELECT id FROM nft_unlocks WHERE radix_address = ? AND nft_key = 'score_100'")
      .get(ADDR) as { id: number };
    assert.equal(queueNftMint(unlock.id, ADDR, "score_100", "Century Score", "uncommon"), 0);
    assert.deepEqual(queue(), []);

    // A legacy row written before this rule must not reach the signer either.
    db.prepare(
      "INSERT INTO nft_mint_queue (nft_unlock_id, radix_address, nft_key, nft_name, rarity) VALUES (?, ?, 'score_100', 'Century Score', 'uncommon')"
    ).run(unlock.id, ADDR);
    assert.equal(claimNextMint(), null);
    assert.equal(queue()[0].attempts, 0);
  });

  it("asking again re-queues a skipped row, and a row that used up its attempts", async () => {
    unlockAll(ADDR);
    const db = getDb();
    const token = issueSession({ radix_address: ADDR }).token;
    await mint(ADDR, "first_grid", token);
    await mint(ADDR, "ten_grids", token);
    db.prepare("UPDATE nft_mint_queue SET status = 'skipped', requested_at = NULL WHERE nft_key = 'first_grid'").run();
    // Asked for two days ago, and every attempt failed since.
    db.prepare(
      "UPDATE nft_mint_queue SET status = 'failed', attempts = 3, last_error = 'boom', requested_at = requested_at - 2 * 86400 WHERE nft_key = 'ten_grids'"
    ).run();
    assert.equal(claimNextMint(), null, "neither row is claimable as it stands");

    assert.equal((await mint(ADDR, "first_grid", token)).body.already, false);
    assert.equal((await mint(ADDR, "ten_grids", token)).body.already, false);
    assert.deepEqual(
      queue().map((r) => [r.nft_key, r.status, r.attempts, r.requested_at !== null]),
      [["first_grid", "pending", 0, true], ["ten_grids", "pending", 0, true]]
    );
    assert.equal(claimNextMint()?.nft_key, "first_grid");
  });

  it("a mint that used up its attempts can be asked for again once a day, not at will", async () => {
    unlockAll(ADDR);
    const db = getDb();
    const token = issueSession({ radix_address: ADDR }).token;
    await mint(ADDR, "first_grid", token);
    const askedAt = queue()[0].requested_at!;
    db.prepare("UPDATE nft_mint_queue SET status = 'failed', attempts = 3, last_error = 'boom'").run();

    // Same day: refused, and the row is left exactly as it was.
    for (let i = 0; i < 3; i++) {
      const res = await mint(ADDR, "first_grid", token);
      assert.equal(res.status, 429);
      assert.equal(res.body.code, "asked_today");
      assert.equal(res.body.retry_at, askedAt + MINT_REASK_SECONDS);
    }
    assert.deepEqual(queue().map((r) => [r.status, r.attempts, r.requested_at]), [["failed", 3, askedAt]]);
    assert.equal(claimNextMint(), null);

    // A day after the last request: put back once, then the day starts again.
    db.prepare("UPDATE nft_mint_queue SET requested_at = requested_at - ?").run(MINT_REASK_SECONDS);
    const again = await mint(ADDR, "first_grid", token);
    assert.deepEqual({ status: again.status, queued: again.body.status, already: again.body.already }, { status: 200, queued: "queued", already: false });
    assert.equal(queue()[0].attempts, 0);
    db.prepare("UPDATE nft_mint_queue SET status = 'failed', attempts = 3").run();
    assert.equal((await mint(ADDR, "first_grid", token)).status, 429);
  });

  it("a mint put back goes to the end of the queue, behind everyone who asked before it", async () => {
    unlockAll(ADDR);
    unlockAll(OTHER);
    const db = getDb();
    const mine = issueSession({ radix_address: ADDR }).token;
    const theirs = issueSession({ radix_address: OTHER }).token;
    await mint(ADDR, "first_grid", mine);
    await mint(OTHER, "first_grid", theirs);
    // ADDR asked first, three days ago, and used up its attempts. OTHER asked a day ago.
    db.prepare(
      "UPDATE nft_mint_queue SET status = 'failed', attempts = 3, created_at = created_at - 3 * 86400, requested_at = requested_at - 3 * 86400 WHERE radix_address = ?"
    ).run(ADDR);
    db.prepare("UPDATE nft_mint_queue SET created_at = created_at - 86400 WHERE radix_address = ?").run(OTHER);

    assert.equal((await mint(ADDR, "first_grid", mine)).status, 200);
    assert.equal(claimNextMint()?.radix_address, OTHER, "the wallet that has been waiting goes first");
    assert.equal(claimNextMint()?.radix_address, ADDR);
  });

  it("a minted collectible is reported as minted and not queued again", async () => {
    unlockAll(ADDR);
    const db = getDb();
    const token = issueSession({ radix_address: ADDR }).token;
    await mint(ADDR, "first_grid", token);
    db.prepare("UPDATE nft_mint_queue SET status = 'minted', tx_hash = 'txid_x'").run();
    db.prepare("UPDATE nft_unlocks SET minted_on_chain = 1 WHERE nft_key = 'first_grid'").run();
    const res = await mint(ADDR, "first_grid", token);
    assert.deepEqual({ status: res.body.status, already: res.body.already }, { status: "minted", already: true });
    assert.equal(queue().length, 1);
  });

  it("the daily cap still holds requested mints back", async () => {
    process.env.NFT_MINT_DAILY_CAP = "1";
    try {
      unlockAll(ADDR);
      const token = issueSession({ radix_address: ADDR }).token;
      await mint(ADDR, "first_grid", token);
      await mint(ADDR, "ten_grids", token);
      const now = new Date("2026-12-30T12:00:00Z");
      assert.equal(claimNextMint(now)?.nft_key, "first_grid");
      assert.equal(claimNextMint(now), null, "second mint waits for the next UTC day");
      assert.equal(queue()[1].status, "pending");
    } finally {
      process.env.NFT_MINT_DAILY_CAP = "10";
    }
  });
});
