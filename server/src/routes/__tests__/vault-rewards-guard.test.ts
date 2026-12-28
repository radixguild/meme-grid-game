process.env.DB_PATH = ":memory:";
process.env.RADIX_NETWORK = "mainnet";
process.env.ADMIN_TOKEN = "test-admin-token";

import { describe, it, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { createApp as CreateApp } from "../../app";
import { getDb, closeDb } from "../../db/connection";
import { runMigrations } from "../../db/migrations/runner";
import { checkMilestoneRewards, distributeTournamentPrizes, settleBoardCompletion } from "../../game/rewards";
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

  it("setup refuses bad lucky-drop numbers, counting the stored values", async () => {
    const lucky = (fields: object) => post({ token_name: "DAN", trigger_type: "lucky_drop", ...fields });
    const bad = [
      { drop_chance: -0.1 },
      { drop_chance: 1.1 },
      { drop_chance: "0.5" },
      { drop_min: "abc" },
      { drop_max: "abc" },
      { drop_min: -500, drop_max: -100 },
      { drop_min: 0 },
      { drop_min: 20 },
      { drop_min: 5, drop_max: 4 },
    ];
    for (const fields of bad) assert.equal((await lucky(fields)).status, 400, JSON.stringify(fields));
    const rows = getDb().prepare("SELECT COUNT(*) AS n FROM reward_config").get() as { n: number };
    assert.equal(rows.n, 0);

    assert.equal((await lucky({ drop_chance: 0.015, drop_min: 100, drop_max: 100 })).status, 200);
    assert.equal((await lucky({ drop_max: 50 })).status, 400, "below the stored drop_min");
    assert.equal((await lucky({ drop_chance: 1 })).status, 200);
  });

  it("a bad stored lucky-drop row records nothing and does not throw", () => {
    const rows: Array<[unknown, unknown, unknown]> = [
      [1, "abc", 10],
      [1, 1, "abc"],
      [1, -500, -100],
      [1, 5, 4],
      ["abc", 1, 10],
      [2, 1, 10],
    ];
    for (const row of rows) {
      getDb().exec("DELETE FROM reward_config");
      getDb()
        .prepare(
          "INSERT INTO reward_config (token_name, trigger_type, drop_chance, drop_min, drop_max) VALUES ('DAN', 'lucky_drop', ?, ?, ?)"
        )
        .run(...row);
      assert.deepEqual(settleBoardCompletion(ADDR, 1, 8), [], JSON.stringify(row));
    }
    assert.equal(remaining(), 1000);
  });

  it("a guest accrues no coins and the vault is not debited", () => {
    configure("milestone", '[{"boards":1,"amount":100}]');
    configure("lucky_drop", null);
    assert.deepEqual(checkMilestoneRewards(GUEST, 1, 1), []);
    assert.deepEqual(settleBoardCompletion(GUEST, 1, 64), []);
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
