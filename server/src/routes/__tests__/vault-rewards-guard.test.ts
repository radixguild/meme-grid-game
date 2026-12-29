process.env.DB_PATH = ":memory:";
process.env.RADIX_NETWORK = "mainnet";
process.env.ADMIN_TOKEN = "test-admin-token";

import { describe, it, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import fs from "node:fs";
import path from "node:path";
import type { createApp as CreateApp } from "../../app";
import { getDb, closeDb } from "../../db/connection";
import { runMigrations } from "../../db/migrations/runner";
import { checkMilestoneRewards } from "../../game/rewards";
import { MAINNET_ACCOUNTS } from "../../__tests__/fixtures/addresses";

const ADDR = MAINNET_ACCOUNTS[0];
const GUEST = "guest_abcdefgh1234";

let baseUrl = "";
let server: ReturnType<ReturnType<typeof CreateApp>["listen"]>;
let ip = 0;

const post = (body: object) =>
  fetch(`${baseUrl}/api/vault/setup`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-admin-token": "test-admin-token",
      "x-forwarded-for": `10.1.0.${++ip}`,
    },
    body: JSON.stringify(body),
  });

const setup = (milestone_config: unknown) =>
  post({ token_name: "DAN", trigger_type: "milestone", milestone_config });

const remaining = () =>
  (getDb().prepare("SELECT remaining AS r FROM vault_balances WHERE token_name = 'DAN'").get() as { r: number }).r;

const configure = (trigger: string, stored: string | null) =>
  getDb()
    .prepare(
      "INSERT INTO reward_config (token_name, trigger_type, drop_chance, milestone_config) VALUES ('DAN', ?, 1, ?)"
    )
    .run(trigger, stored);

describe("coin rewards: config validation and guests", () => {
  before(async () => {
    runMigrations(getDb());
    const { createApp } = await import("../../app");
    server = createApp().listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  beforeEach(() => {
    getDb().exec(
      "DELETE FROM reward_history; DELETE FROM reward_config; DELETE FROM vault_balances; DELETE FROM rolls; DELETE FROM boards; DELETE FROM players;"
    );
    getDb().prepare("INSERT INTO vault_balances (token_name, total_deposited) VALUES ('DAN', 1000)").run();
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDb();
  });

  it("setup refuses a malformed milestone_config and stores nothing", async () => {
    const bad = [
      { boards: 1, amount: 100 },
      "x",
      0,
      [],
      [null],
      [{ boards: "1", amount: 100 }],
      [{ boards: 1.5, amount: 100 }],
      [{ boards: 0, amount: 100 }],
      [{ boards: 1, amount: 0 }],
      [{ boards: 1, amount: "100" }],
    ];
    for (const value of bad) assert.equal((await setup(value)).status, 400, JSON.stringify(value));
    const rows = getDb().prepare("SELECT COUNT(*) AS n FROM reward_config").get() as { n: number };
    assert.equal(rows.n, 0);
    assert.equal((await setup([{ boards: 1, amount: 100 }])).status, 200);
  });

  it("a bad stored row is skipped, not thrown", () => {
    for (const stored of ['{"boards":1,"amount":5}', "not json", '[null,{"boards":"1","amount":5}]']) {
      getDb().exec("DELETE FROM reward_config");
      configure("milestone", stored);
      assert.deepEqual(checkMilestoneRewards(ADDR, 1, 1), [], stored);
    }
  });

  it("setup refuses lucky_drop: coin gifts are fixed, never drawn", async () => {
    const res = await post({ token_name: "DAN", trigger_type: "lucky_drop", drop_chance: 1, drop_min: 1, drop_max: 1 });
    assert.equal(res.status, 400);
    assert.match(((await res.json()) as any).error, /retired/);
    const rows = getDb().prepare("SELECT COUNT(*) AS n FROM reward_config").get() as { n: number };
    assert.equal(rows.n, 0);
  });

  it("a lucky_drop row left in the table is not published", async () => {
    configure("lucky_drop", null);
    configure("milestone", '[{"boards":1,"amount":100}]');
    const res = await fetch(`${baseUrl}/api/vault/config`, { headers: { "x-forwarded-for": `10.1.1.${++ip}` } });
    const body = (await res.json()) as any;
    assert.deepEqual(body.configs.map((c: any) => c.trigger_type), ["milestone"]);
    assert.ok(!("drop_chance" in body.configs[0]));
  });

  it("the public config carries the milestone list in force, stored or default", async () => {
    configure("milestone", '[{"boards":1,"amount":100},{"boards":5,"amount":250}]');
    getDb().prepare("INSERT INTO vault_balances (token_name, total_deposited) VALUES ('FOX', 10)").run();
    getDb()
      .prepare("INSERT INTO reward_config (token_name, trigger_type, drop_chance, milestone_config) VALUES ('FOX', 'milestone', 1, NULL)")
      .run();
    const res = await fetch(`${baseUrl}/api/vault/config`, { headers: { "x-forwarded-for": `10.1.1.${++ip}` } });
    const body = (await res.json()) as any;
    assert.equal(body.rewards_enabled, true);
    const dan = body.configs.find((c: any) => c.token_name === "DAN");
    assert.deepEqual(dan.milestones, [{ boards: 1, amount: 100 }, { boards: 5, amount: 250 }]);
    // No stored list: the page is shown the built-in one the game would apply,
    // which is what a player with ten boards is actually paid from.
    const fox = body.configs.find((c: any) => c.token_name === "FOX");
    assert.equal(fox.milestones[0].boards, 10);
    assert.equal(checkMilestoneRewards(ADDR, 10, 7).find((d) => d.token_name === "FOX")?.amount, fox.milestones[0].amount);
  });

  it("the public config says which coins can still be given: funded is the test the game applies", async () => {
    const config = async () => {
      const res = await fetch(`${baseUrl}/api/vault/config`, { headers: { "x-forwarded-for": `10.1.4.${++ip}` } });
      return ((await res.json()) as any).configs as Array<{ token_name: string; funded: boolean; remaining: number }>;
    };
    configure("milestone", '[{"boards":1,"amount":100}]');
    // A rule with no coin loaded at all, and one whose coin is spent.
    getDb()
      .prepare("INSERT INTO reward_config (token_name, trigger_type, milestone_config) VALUES ('FOX', 'milestone', ?)")
      .run('[{"boards":1,"amount":5}]');
    getDb()
      .prepare("INSERT INTO reward_config (token_name, trigger_type, milestone_config) VALUES ('PEPE', 'milestone', ?)")
      .run('[{"boards":1,"amount":5}]');
    getDb()
      .prepare("INSERT INTO vault_balances (token_name, total_deposited, total_distributed) VALUES ('PEPE', 50, 50)")
      .run();

    assert.deepEqual(
      (await config()).map((c) => [c.token_name, c.funded, c.remaining]),
      [["DAN", true, 1000], ["FOX", false, 0], ["PEPE", false, 0]]
    );
    // What the game gives agrees with the flag: only the funded coin.
    assert.deepEqual(checkMilestoneRewards(ADDR, 1, 1).map((d) => d.token_name), ["DAN"]);
  });

  it("a guest accrues no coins and the vault is not debited", () => {
    configure("milestone", '[{"boards":1,"amount":100}]');
    assert.deepEqual(checkMilestoneRewards(GUEST, 1, 1), []);
    assert.equal(remaining(), 1000);
    assert.equal(checkMilestoneRewards(ADDR, 1, 2).length, 1);
    assert.equal(remaining(), 900);
  });

  it("setup refuses tournament: no coin depends on a leaderboard place", async () => {
    const res = await post({ token_name: "DAN", trigger_type: "tournament", tournament_pool_pct: 0.5 });
    assert.equal(res.status, 400);
    assert.match(((await res.json()) as any).error, /retired/);
    const rows = getDb().prepare("SELECT COUNT(*) AS n FROM reward_config").get() as { n: number };
    assert.equal(rows.n, 0);
  });

  it("the tournament run is refused and accrues nothing, even with a stored row and a ranked wallet", async () => {
    configure("tournament", null);
    const db = getDb();
    db.prepare("INSERT INTO players (radix_address) VALUES (?)").run(ADDR);
    const board = db.prepare("INSERT INTO boards (radix_address, grid) VALUES (?, '[]')").run(ADDR);
    db.prepare(
      `INSERT INTO rolls (board_id, radix_address, cell_row, cell_col, cell_type, old_hits, new_hits, xp_earned)
       VALUES (?, ?, 0, 0, 'normal', 0, 1, 900)`
    ).run(board.lastInsertRowid, ADDR);

    const res = await fetch(`${baseUrl}/api/vault/tournament`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-admin-token": "test-admin-token",
        "x-forwarded-for": `10.1.2.${++ip}`,
      },
      body: JSON.stringify({ week_label: "w" }),
    });
    assert.equal(res.status, 410);
    assert.match(((await res.json()) as any).error, /retired/);
    assert.deepEqual(db.prepare("SELECT id FROM reward_history").all(), []);
    assert.equal(remaining(), 1000);
  });

  it("a tournament row left in the table is not published", async () => {
    configure("tournament", null);
    configure("milestone", '[{"boards":1,"amount":100}]');
    const res = await fetch(`${baseUrl}/api/vault/config`, { headers: { "x-forwarded-for": `10.1.3.${++ip}` } });
    const body = (await res.json()) as any;
    assert.deepEqual(body.configs.map((c: any) => c.trigger_type), ["milestone"]);
    assert.ok(!("tournament_splits" in body.configs[0]));
  });

  it("only the milestone rule writes a coin gift: every reward_history insert in src is a milestone", () => {
    const root = path.resolve(__dirname, "../..");
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== "__tests__" && entry.name !== "node_modules") walk(full);
        } else if (entry.name.endsWith(".ts") && /INSERT INTO reward_history/.test(fs.readFileSync(full, "utf8"))) {
          hits.push(path.relative(root, full));
        }
      }
    };
    walk(root);
    assert.deepEqual(hits, [path.join("game", "rewards.ts")]);
    const src = fs.readFileSync(path.join(root, "game", "rewards.ts"), "utf8");
    assert.equal(src.match(/INSERT INTO reward_history/g)?.length, 1);
    assert.match(src, /VALUES \(\?, \?, \?, 'milestone', \?, \?, 'pending'\)/);
  });

  it("a gift is the published amount, or what is left of the coin if that is less", () => {
    configure("milestone", '[{"boards":1,"amount":100}]');
    getDb().prepare("UPDATE vault_balances SET total_deposited = 40 WHERE token_name = 'DAN'").run();
    const drops = checkMilestoneRewards(ADDR, 1, 1);
    assert.equal(drops.length, 1);
    assert.equal(drops[0].amount, 40);
    assert.equal(remaining(), 0);
  });
});
