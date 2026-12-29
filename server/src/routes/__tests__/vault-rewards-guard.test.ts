process.env.DB_PATH = ":memory:";
process.env.RADIX_NETWORK = "mainnet";
process.env.ADMIN_TOKEN = "test-admin-token";

import { describe, it, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { createApp as CreateApp } from "../../app";
import { getDb, closeDb } from "../../db/connection";
import { runMigrations } from "../../db/migrations/runner";
import { checkMilestoneRewards, distributeTournamentPrizes } from "../../game/rewards";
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

  it("a guest accrues no coins and the vault is not debited", () => {
    configure("milestone", '[{"boards":1,"amount":100}]');
    assert.deepEqual(checkMilestoneRewards(GUEST, 1, 1), []);
    assert.equal(remaining(), 1000);
    assert.equal(checkMilestoneRewards(ADDR, 1, 2).length, 1);
    assert.equal(remaining(), 900);
  });

  it("a guest takes no tournament place", () => {
    configure("tournament", null);
    const db = getDb();
    for (const [address, xp] of [[GUEST, 900], [ADDR, 100]] as const) {
      db.prepare("INSERT INTO players (radix_address) VALUES (?)").run(address);
      const board = db.prepare("INSERT INTO boards (radix_address, grid) VALUES (?, '[]')").run(address);
      db.prepare(
        `INSERT INTO rolls (board_id, radix_address, cell_row, cell_col, cell_type, old_hits, new_hits, xp_earned)
         VALUES (?, ?, 0, 0, 'normal', 0, 1, ?)`
      ).run(board.lastInsertRowid, address, xp);
    }
    assert.equal(distributeTournamentPrizes("w").length, 1);
    assert.deepEqual(db.prepare("SELECT radix_address AS a FROM reward_history").all(), [{ a: ADDR }]);
  });
});
