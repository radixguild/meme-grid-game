process.env.DB_PATH = ":memory:";
process.env.RADIX_NETWORK = "mainnet";
process.env.ADMIN_TOKEN = "test-admin-token";

import { describe, it, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import type { createApp as CreateApp } from "../../app";
import { getDb, closeDb } from "../../db/connection";
import { runMigrations } from "../../db/migrations/runner";
import { issueSession } from "../../auth/session";
import { MAINNET_ACCOUNTS } from "../../__tests__/fixtures/addresses";

const ADDR = MAINNET_ACCOUNTS[0];
const OTHER = MAINNET_ACCOUNTS[1];
const GUEST = "guest_abcdefgh1234";
const TX = `txid_rdx1${"q".repeat(58)}`;
const OTHER_TX = `txid_rdx1${"p".repeat(58)}`;

let baseUrl = "";
let server: ReturnType<ReturnType<typeof CreateApp>["listen"]>;

// The admin and POST limiters count per IP, so each request gets its own
// forwarded address (trust proxy = 1).
let ip = 0;

async function call(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = { "x-admin-token": "test-admin-token" }
) {
  ip++;
  const res = await fetch(`${baseUrl}/api${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      "x-forwarded-for": `10.0.${ip >> 8}.${ip & 255}`,
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}

const grant = (rolls: unknown, task_ref: unknown, address: string = ADDR) =>
  call("POST", `/admin/players/${address}/rolls`, { rolls, task_ref });

const balance = (address: string = ADDR) =>
  (getDb().prepare("SELECT meme_balance AS b FROM players WHERE radix_address = ?").get(address) as
    | { b: number }
    | undefined)?.b;

function addReward(address: string, amount = 100): number {
  return Number(
    getDb()
      .prepare(
        "INSERT INTO reward_history (radix_address, token_name, amount, trigger_type) VALUES (?, 'DAN', ?, 'milestone')"
      )
      .run(address, amount).lastInsertRowid
  );
}

const statusOf = (id: number) =>
  getDb().prepare("SELECT status, tx_id FROM reward_history WHERE id = ?").get(id) as {
    status: string;
    tx_id: string | null;
  };

const markSent = (ids: unknown, tx_id: string) => call("POST", "/admin/rewards/sent", { ids, tx_id });

describe("admin task grants and sent rewards", () => {
  before(async () => {
    runMigrations(getDb());
    const { createApp } = await import("../../app");
    server = createApp().listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  beforeEach(() => {
    getDb().exec(
      "DELETE FROM reward_history; DELETE FROM roll_credits; DELETE FROM starting_balance_grants; DELETE FROM auth_sessions; DELETE FROM players;"
    );
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDb();
  });

  it("refuses every new route without the admin token", async () => {
    const calls = [
      await call("POST", `/admin/players/${ADDR}/rolls`, { rolls: 10, task_ref: "t1" }, {}),
      await call("GET", "/admin/rewards/pending", undefined, { "x-admin-token": "wrong" }),
      await call("POST", "/admin/rewards/sent", { ids: [1], tx_id: TX }, {}),
    ];
    assert.deepEqual(calls.map((c) => c.status), [401, 401, 401]);
    assert.equal(balance(), undefined);
  });

  it("grants to a player who has never visited, and the 15 free rolls still arrive", async () => {
    const res = await grant(90, "task-1");
    assert.deepEqual(res.body, { ok: true, applied: true });
    assert.equal(balance(), 90);
    const { token } = issueSession({ radix_address: ADDR });
    const visit = await call("GET", `/game/${ADDR}`, undefined, { authorization: `Bearer ${token}` });
    assert.equal(visit.status, 200);
    assert.equal(balance(), 105);
  });

  it("pays a task ref once per player", async () => {
    await grant(90, "task-1");
    const replay = await grant(90, "task-1");
    assert.deepEqual(replay.body, { ok: true, applied: false });
    assert.equal(balance(), 90);
    await grant(90, "task-1", OTHER);
    assert.equal(balance(OTHER), 90);
  });

  it("caps the first grant at 90 and later grants at 10", async () => {
    assert.equal((await grant(91, "task-1")).status, 400);
    assert.equal(balance(), undefined, "a refused grant creates no player row");
    await grant(90, "task-1");
    assert.equal((await grant(11, "task-2")).status, 400);
    assert.equal((await grant(10, "task-2")).status, 200);
    assert.equal(balance(), 100);
  });

  it("refuses bad input", async () => {
    for (const rolls of [0, -5, 1.5, "10"]) assert.equal((await grant(rolls, "t")).status, 400);
    assert.equal((await grant(10, "")).status, 400);
    assert.equal((await grant(10, "t", "account_rdx1nonsense")).status, 400);
    assert.equal((await grant(10, "t", GUEST)).status, 401, "an id this server never issued");
  });

  it("lists claimed and pending rewards as owed, and drops them once sent", async () => {
    const a = addReward(ADDR, 100);
    const b = addReward(ADDR, 50);
    getDb().prepare("UPDATE reward_history SET status = 'claimed' WHERE id = ?").run(b);
    addReward(GUEST, 5);

    const owed = (await call("GET", "/admin/rewards/pending")).body.players;
    const mine = owed.find((p: any) => p.address === ADDR);
    assert.equal(mine.totals.DAN, 150);
    assert.equal(mine.sendable, true);
    assert.equal(owed.find((p: any) => p.address === GUEST).sendable, false);

    assert.deepEqual((await markSent([a, b], TX)).body, { ok: true, marked: 2, already: 0 });
    assert.deepEqual(statusOf(a), { status: "distributed", tx_id: TX });
    const left = (await call("GET", "/admin/rewards/pending")).body.players;
    assert.equal(left.some((p: any) => p.address === ADDR), false);
    const view = (await call("GET", `/vault/rewards/${ADDR}`)).body;
    assert.equal(view.summary.total_sent, 150);
    assert.equal(view.summary.total_claimed, 0);
  });

  it("is all or nothing, and never overwrites a transaction id", async () => {
    const a = addReward(ADDR);
    const guest = addReward(GUEST);
    for (const ids of [[a, 999999], [a, guest]]) {
      assert.equal((await markSent(ids, TX)).status, 409);
      assert.equal(statusOf(a).status, "pending");
    }
    await markSent([a], TX);
    assert.deepEqual((await markSent([a], TX)).body, { ok: true, marked: 0, already: 1 });
    assert.equal((await markSent([a], OTHER_TX)).status, 409);
    assert.equal(statusOf(a).tx_id, TX);
    assert.equal((await markSent([a], "nope")).status, 400);
    assert.equal((await markSent([], TX)).status, 400);
  });

  it("a claim does not say coins were sent", async () => {
    const a = addReward(ADDR);
    getDb().prepare("INSERT INTO players (radix_address) VALUES (?)").run(ADDR);
    const { token } = issueSession({ radix_address: ADDR });
    const res = await call("POST", `/vault/claim/${ADDR}`, undefined, {
      authorization: `Bearer ${token}`,
    });
    assert.equal(res.body.sent, false);
    assert.match(res.body.message, /No coins have been sent/);
    assert.equal(statusOf(a).status, "claimed");
  });
});
