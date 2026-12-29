process.env.DB_PATH = ":memory:";
process.env.RADIX_NETWORK = "mainnet";
process.env.ADMIN_TOKEN = "test-admin-token";

import { describe, it, before, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import http from "node:http";
import type { createApp as CreateApp } from "../../app";
import { getDb, closeDb } from "../../db/connection";
import { runMigrations } from "../../db/migrations/runner";
import { issueSession } from "../../auth/session";
import { MAINNET_ACCOUNTS } from "../../__tests__/fixtures/addresses";

const ADDR = MAINNET_ACCOUNTS[0];
const OTHER = MAINNET_ACCOUNTS[1];
const THIRD = MAINNET_ACCOUNTS[2];
const FOURTH = MAINNET_ACCOUNTS[3];
const GUEST = "guest_abcdefgh1234";
const TX = `txid_rdx1${"q".repeat(58)}`;
const OTHER_TX = `txid_rdx1${"p".repeat(58)}`;

let baseUrl = "";
let server: ReturnType<ReturnType<typeof CreateApp>["listen"]>;

// A stand-in Gateway. POST /api/admin/rewards/sent reads the transaction from
// it before recording anything; `gatewayReply` decides what it says.
// GATEWAY_URL is read when services/gateway.ts loads, so it is set in before().
let gateway: http.Server;
let gatewayCalls: string[] = [];
let gatewayReply: (intentHash: string) => { status: number; body: unknown };

const committed = (changes: Array<[string, string, string]> = []) => ({
  status: 200,
  body: {
    transaction: {
      transaction_status: "CommittedSuccess",
      balance_changes: {
        fungible_balance_changes: changes.map(([entity_address, resource_address, balance_change]) => ({
          entity_address,
          resource_address,
          balance_change,
        })),
      },
    },
  },
});

const DAN_RESOURCE = "resource_rdx1tknxxxxxxxxxradxrdxxxxxxxxx009923554798xxxxxxxxxradxrd";
const recordResource = () =>
  getDb()
    .prepare("INSERT INTO vault_balances (token_name, token_resource, total_deposited) VALUES ('DAN', ?, 1000)")
    .run(DAN_RESOURCE);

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
    gateway = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        const intentHash = JSON.parse(raw || "{}").intent_hash ?? "";
        gatewayCalls.push(`${req.url} ${intentHash}`);
        const reply = gatewayReply(intentHash);
        res.writeHead(reply.status, { "content-type": "application/json" });
        res.end(JSON.stringify(reply.body));
      });
    });
    await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
    process.env.GATEWAY_URL = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;

    runMigrations(getDb());
    const { createApp } = await import("../../app");
    server = createApp().listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  beforeEach(() => {
    getDb().exec(
      "DELETE FROM reward_history; DELETE FROM vault_balances; DELETE FROM roll_credits; DELETE FROM starting_balance_grants; DELETE FROM auth_sessions; DELETE FROM players;"
    );
    gatewayCalls = [];
    // Default: the transaction is committed. No coin has a resource on record
    // unless a test calls recordResource(), so no deposit is checked.
    gatewayReply = () => committed();
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await new Promise<void>((resolve) => gateway.close(() => resolve()));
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

    assert.deepEqual((await markSent([a, b], TX)).body, {
      ok: true, marked: 2, already: 0, deposits_checked: 0, unchecked_tokens: ["DAN"],
    });
    assert.deepEqual(gatewayCalls, [`/transaction/committed-details ${TX}`]);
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
    assert.deepEqual(gatewayCalls, [], "a request that is wrong by itself costs no Gateway call");
    await markSent([a], TX);
    const replay = (await markSent([a], TX)).body;
    assert.deepEqual({ marked: replay.marked, already: replay.already }, { marked: 0, already: 1 });
    assert.equal((await markSent([a], OTHER_TX)).status, 409);
    assert.equal(statusOf(a).tx_id, TX);
    assert.equal((await markSent([a], "nope")).status, 400);
    assert.equal((await markSent([], TX)).status, 400);
  });

  it("refuses a transaction id the ledger has not committed, and records nothing", async () => {
    const a = addReward(ADDR);
    const replies: Array<[string, { status: number; body: unknown }, number]> = [
      ["unknown to the Gateway", { status: 404, body: { message: "Transaction not found" } }, 409],
      ["failed", { status: 200, body: { transaction: { transaction_status: "CommittedFailure" } } }, 409],
      ["still pending", { status: 200, body: { transaction: { transaction_status: "Pending" } } }, 409],
      ["empty reply", { status: 200, body: {} }, 409],
      ["Gateway down", { status: 503, body: {} }, 502],
    ];
    for (const [name, reply, expected] of replies) {
      gatewayReply = () => reply;
      const res = await markSent([a], TX);
      assert.equal(res.status, expected, name);
      assert.equal(res.body.ok, false, name);
      assert.deepEqual(statusOf(a), { status: "pending", tx_id: null }, name);
    }
    assert.match((await markSent([a], TX)).body.error, /nothing was recorded/);
    assert.equal(gatewayCalls.length, replies.length + 1);
  });

  it("with the coin's resource on record, each player must have received their coins in that transaction", async () => {
    recordResource();
    const mine = addReward(ADDR, 100);
    const mine2 = addReward(ADDR, 25);
    const theirs = addReward(OTHER, 100);

    // OTHER's deposit was refused and refunded: the transaction still committed.
    gatewayReply = () => committed([[ADDR, DAN_RESOURCE, "125"]]);
    const refused = await markSent([mine, mine2, theirs], TX);
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, new RegExp(`did not pay 1 of 2 expected deposits.*reward ${theirs}: 100 DAN to ${OTHER}`));
    assert.deepEqual(refused.body.unpaid_reward_ids, [theirs]);
    assert.deepEqual(refused.body.recordable_ids, [mine, mine2]);
    assert.equal(statusOf(mine).status, "pending", "all or nothing");

    // The players who were paid can be recorded; the refused one stays owed.
    const paid = await markSent([mine, mine2], TX);
    assert.deepEqual(paid.body, { ok: true, marked: 2, already: 0, deposits_checked: 1, unchecked_tokens: [] });
    assert.equal(statusOf(theirs).status, "pending");

    // A short deposit is refused too.
    gatewayReply = () => committed([[OTHER, DAN_RESOURCE, "99.99"]]);
    assert.equal((await markSent([theirs], OTHER_TX)).status, 409);
    gatewayReply = () => committed([[OTHER, DAN_RESOURCE, "100"]]);
    assert.equal((await markSent([theirs], OTHER_TX)).status, 200);
  });

  it("a partly refused batch names every unpaid player, and the ids it lists as recordable do record", async () => {
    recordResource();
    const paidA = addReward(ADDR, 100);
    const unpaidB = addReward(OTHER, 100);
    const unpaidC = addReward(THIRD, 50);
    const paidC2 = addReward(FOURTH, 10);

    // Two of four deposits were refused and refunded.
    gatewayReply = () => committed([[ADDR, DAN_RESOURCE, "100"], [FOURTH, DAN_RESOURCE, "10"]]);
    const refused = await markSent([paidA, unpaidB, unpaidC, paidC2], TX);
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, /did not pay 2 of 4 expected deposits/);
    assert.match(refused.body.error, new RegExp(`reward ${unpaidB}: 100 DAN to ${OTHER}`));
    assert.match(refused.body.error, new RegExp(`reward ${unpaidC}: 50 DAN to ${THIRD}`));
    assert.deepEqual(refused.body.unpaid_reward_ids, [unpaidB, unpaidC]);
    assert.deepEqual(refused.body.recordable_ids, [paidA, paidC2]);
    for (const id of [paidA, unpaidB, unpaidC, paidC2]) assert.equal(statusOf(id).status, "pending");

    const recorded = await markSent(refused.body.recordable_ids, TX);
    assert.equal(recorded.status, 200);
    assert.equal(recorded.body.marked, 2);
    assert.equal(statusOf(unpaidB).status, "pending");
    assert.equal(statusOf(unpaidC).status, "pending");

    // What is still owed is exactly the unpaid pair: the next sheet pays nobody twice.
    const owed = await call("GET", "/admin/rewards/pending");
    const owedIds = owed.body.players.flatMap((p: any) => p.rewards.map((r: any) => r.id)).sort((a: number, b: number) => a - b);
    assert.deepEqual(owedIds, [unpaidB, unpaidC]);
  });

  it("two coin names on one resource are added together: one deposit cannot stand for both", async () => {
    recordResource();
    getDb()
      .prepare("INSERT INTO vault_balances (token_name, token_resource, total_deposited) VALUES ('DAN2', ?, 1000)")
      .run(DAN_RESOURCE);
    const dan = addReward(ADDR, 100);
    const dan2 = Number(
      getDb()
        .prepare(
          "INSERT INTO reward_history (radix_address, token_name, amount, trigger_type) VALUES (?, 'DAN2', 100, 'milestone')"
        )
        .run(ADDR).lastInsertRowid
    );

    gatewayReply = () => committed([[ADDR, DAN_RESOURCE, "100"]]);
    const half = await markSent([dan, dan2], TX);
    assert.equal(half.status, 409, "100 arrived; 200 of this resource is owed");
    assert.deepEqual(half.body.unpaid_reward_ids, [dan, dan2]);
    assert.equal(statusOf(dan).status, "pending");

    gatewayReply = () => committed([[ADDR, DAN_RESOURCE, "200"]]);
    assert.equal((await markSent([dan, dan2], TX)).status, 200);
  });

  it("one transaction cannot be recorded twice for the same coins in two calls", async () => {
    recordResource();
    const first = addReward(ADDR, 100);
    const second = addReward(ADDR, 100);
    gatewayReply = () => committed([[ADDR, DAN_RESOURCE, "100"]]);
    assert.equal((await markSent([first], TX)).status, 200);
    const again = await markSent([second], TX);
    assert.equal(again.status, 409, "the transaction deposited 100, not 200");
    assert.equal(statusOf(second).status, "pending");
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
