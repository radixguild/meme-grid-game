/**
 * The payout sheet and the check on a payout that was sent. Both are pure:
 * no network, no key, no database.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { RadixEngineToolkit, NetworkId, EntityType } from "@radixdlt/radix-engine-toolkit";
import {
  buildPayoutSheet,
  evaluatePayoutTransaction,
  formatUnits,
  toUnits,
  type ExpectedDeposit,
} from "../payout";
import { describeSheet, parseArgs, readNetwork } from "../../tools/payout-sheet";
import type { OwedPlayer, OwedReward } from "../../db/queries/admin-rewards";
import { MAINNET_ACCOUNTS, STOKENET_ACCOUNTS } from "../../__tests__/fixtures/addresses";

const [PRIZE, ALICE, BOB] = MAINNET_ACCOUNTS;

/**
 * A checksum-valid mainnet fungible resource address made from fixed bytes
 * (bech32m, entity byte 0x5d = fungible resource manager, then 29 bytes of
 * `fill`). It stands in for a coin's resource; no such resource is claimed to
 * exist and nothing is sent anywhere. The toolkit decodes it below, which is
 * the check that this encoder is right.
 */
function fungibleResource(fill: number): string {
  const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
  const hrp = "resource_rdx";
  const bytes = [0x5d, ...new Array(29).fill(fill)];
  const five: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      five.push((acc >> bits) & 31);
    }
  }
  if (bits > 0) five.push((acc << (5 - bits)) & 31);
  const polymod = (values: number[]) => {
    const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
    let chk = 1;
    for (const v of values) {
      const top = chk >>> 25;
      chk = ((chk & 0x1ffffff) << 5) ^ v;
      for (let i = 0; i < 5; i++) if ((top >>> i) & 1) chk ^= GEN[i];
    }
    return chk >>> 0;
  };
  const expand = [...hrp].map((c) => c.charCodeAt(0) >> 5).concat(0, [...hrp].map((c) => c.charCodeAt(0) & 31));
  const mod = polymod([...expand, ...five, 0, 0, 0, 0, 0, 0]) ^ 0x2bc830a3;
  const checksum = [0, 1, 2, 3, 4, 5].map((i) => (mod >>> (5 * (5 - i))) & 31);
  return `${hrp}1${[...five, ...checksum].map((v) => CHARSET[v]).join("")}`;
}

const DAN = fungibleResource(1);
const FOX = fungibleResource(2);
const GUEST = "guest_abcdefgh1234";

let nextId = 1;
const reward = (token_name: string, amount: number, id = nextId++): OwedReward => ({
  id,
  token_name,
  amount,
  trigger_type: "milestone",
  trigger_detail: "1 boards",
  status: "pending",
  created_at: 0,
});

const player = (address: string, rewards: OwedReward[]): OwedPlayer => ({
  address,
  sendable: address.startsWith("account_"),
  totals: {},
  rewards,
});

const sheetFor = (owed: OwedPlayer[], extra: Partial<Parameters<typeof buildPayoutSheet>[0]> = {}) =>
  buildPayoutSheet({
    owed,
    resources: { DAN, FOX },
    prizeAccount: PRIZE,
    networkId: NetworkId.Mainnet,
    ...extra,
  });

describe("test fixtures", () => {
  it("the stand-in coin resources are valid mainnet fungible resource addresses", async () => {
    for (const address of [DAN, FOX]) {
      const decoded = await RadixEngineToolkit.Address.decode(address);
      assert.equal(decoded.networkId, NetworkId.Mainnet);
      assert.equal(decoded.entityType, EntityType.GlobalFungibleResourceManager);
    }
    assert.notEqual(DAN, FOX);
  });
});

describe("amount handling", () => {
  it("turns stored amounts into whole millionths and back without float noise", () => {
    assert.equal(toUnits(100), 100_000_000);
    assert.equal(toUnits(0.07), 70_000);
    assert.equal(formatUnits(toUnits(0.1)! + toUnits(0.2)!), "0.3");
    assert.equal(formatUnits(100_000_000), "100");
    assert.equal(formatUnits(1_500_000), "1.5");
    assert.equal(formatUnits(1), "0.000001");
  });

  it("refuses anything that is not a positive finite number", () => {
    for (const bad of [0, -1, NaN, Infinity, "5", null, undefined, 1e-9]) {
      assert.equal(toUnits(bad), null, String(bad));
    }
  });
});

describe("buildPayoutSheet", () => {
  it("prints one manifest the Radix toolkit accepts: withdraw, refund-on-refusal deposits, leftovers back", async () => {
    const sheet = await sheetFor([
      player(ALICE, [reward("DAN", 100, 1), reward("FOX", 100, 2), reward("DAN", 25, 5)]),
      player(BOB, [reward("DAN", 100, 3)]),
    ]);

    const valid = await RadixEngineToolkit.Instructions.staticallyValidate(
      { kind: "String", value: sheet.manifest },
      NetworkId.Mainnet
    );
    assert.equal(valid.kind, "Valid");

    const parsed = (await RadixEngineToolkit.Instructions.convert(
      { kind: "String", value: sheet.manifest },
      NetworkId.Mainnet,
      "Parsed"
    )) as any;
    const steps = parsed.value.map((i: any) =>
      i.kind === "CallMethod" ? `${i.methodName}@${i.address.value}` : `${i.kind}:${String(i.amount)}`
    );
    assert.deepEqual(steps, [
      `withdraw@${PRIZE}`,
      "TakeFromWorktop:125",
      `try_deposit_or_refund@${ALICE}`,
      "TakeFromWorktop:100",
      `try_deposit_or_refund@${BOB}`,
      `withdraw@${PRIZE}`,
      "TakeFromWorktop:100",
      `try_deposit_or_refund@${ALICE}`,
      `deposit_batch@${PRIZE}`,
    ]);
    // Each coin is withdrawn once, for exactly what its deposits add up to.
    const withdrawn = parsed.value
      .filter((i: any) => i.kind === "CallMethod" && i.methodName === "withdraw")
      .map((i: any) => [i.args.fields[0].value.value, String(i.args.fields[1].value)]);
    assert.deepEqual(withdrawn, [[DAN, "225"], [FOX, "100"]]);

    assert.deepEqual(sheet.totals, [
      { token_name: "DAN", resource: DAN, amount: "225" },
      { token_name: "FOX", resource: FOX, amount: "100" },
    ]);
    assert.deepEqual(sheet.reward_ids, [1, 2, 3, 5]);
    assert.deepEqual(sheet.skipped, []);
  });

  it("has no fee line, no proof, no mint and no abort-style deposit", async () => {
    const sheet = await sheetFor([player(ALICE, [reward("DAN", 100)])]);
    for (const banned of ["lock_fee", "create_proof", "MINT", "try_deposit_or_abort", "try_deposit_batch_or_abort"]) {
      assert.ok(!sheet.manifest.includes(banned), banned);
    }
    // The only accounts named are the prize account and the player.
    const accounts = new Set(sheet.manifest.match(/account_[a-z0-9_]+/g));
    assert.deepEqual([...accounts].sort(), [PRIZE, ALICE].sort());
  });

  it("leaves out guests, held-back ids, bad amounts, unknown coins and rewards owed to the prize account", async () => {
    const sheet = await sheetFor(
      [
        player(GUEST, [reward("DAN", 100, 10)]),
        player(ALICE, [reward("DAN", 100, 11), reward("DAN", 50, 12), reward("PEPE", 5, 13), reward("DAN", -5, 14)]),
        player(PRIZE, [reward("DAN", 100, 15)]),
        player(STOKENET_ACCOUNTS[0], [reward("DAN", 100, 16)]),
      ],
      { excludeIds: new Set([12]) }
    );
    assert.deepEqual(sheet.reward_ids, [11]);
    assert.deepEqual(
      sheet.skipped.map((s) => [s.reward_id, s.reason]),
      [
        [10, "guest: no wallet"],
        [12, "held back (excluded)"],
        [13, "no resource address on record for this coin"],
        [14, "amount is not a positive number"],
        [15, "owed to the prize account itself"],
        [16, "not a valid account address on this network"],
      ]
    );
    assert.deepEqual(sheet.totals, [{ token_name: "DAN", resource: DAN, amount: "100" }]);
  });

  it("leaves out a coin whose recorded resource is not a fungible resource address", async () => {
    const sheet = await sheetFor([player(ALICE, [reward("DAN", 100, 20), reward("FOX", 1, 21)])], {
      resources: { DAN: ALICE, FOX: "resource_rdx1notarealaddress" },
    });
    assert.equal(sheet.manifest, "");
    assert.deepEqual(sheet.skipped.map((s) => s.reward_id), [20, 21]);
  });

  it("prints nothing when nothing is owed", async () => {
    const sheet = await sheetFor([]);
    assert.equal(sheet.manifest, "");
    assert.deepEqual(sheet.reward_ids, []);
    assert.ok(describeSheet(sheet, "mainnet").includes("Nothing to pay."));
  });

  it("refuses a prize account that is not a real account address on this network", async () => {
    for (const bad of ["account_rdx1notreal", DAN, STOKENET_ACCOUNTS[0], GUEST, ""]) {
      await assert.rejects(() => sheetFor([], { prizeAccount: bad }), /prize account/, bad);
    }
  });

  it("the printed summary names every payee, the totals and the ids to record", async () => {
    const sheet = await sheetFor([player(ALICE, [reward("DAN", 100, 30)]), player(GUEST, [reward("DAN", 1, 31)])]);
    const text = describeSheet(sheet, "mainnet").join("\n");
    assert.match(text, /Nothing has been sent/);
    assert.ok(text.includes(`100 DAN -> ${ALICE}  (reward 30)`));
    assert.ok(text.includes(`100 DAN  (${DAN})`));
    assert.ok(text.includes("[30]"));
    assert.ok(text.includes("reward 31"));
  });
});

describe("payout-sheet arguments", () => {
  it("takes the prize account and optional held-back ids", () => {
    assert.deepEqual(parseArgs([PRIZE]), { prizeAccount: PRIZE, exclude: new Set() });
    assert.deepEqual(parseArgs([PRIZE, "--exclude", "12,15"]), { prizeAccount: PRIZE, exclude: new Set([12, 15]) });
  });

  it("refuses a missing account, a bad id list and anything it does not know", () => {
    assert.throws(() => parseArgs([]), /usage/);
    assert.throws(() => parseArgs([PRIZE, "--exclude", "x"]), /reward ids/);
    assert.throws(() => parseArgs([PRIZE, "--exclude"]), /reward ids/);
    assert.throws(() => parseArgs([PRIZE, "--send"]), /unknown argument/);
    assert.throws(() => parseArgs([PRIZE, ALICE]), /unknown argument/);
  });
});

describe("payout-sheet network", () => {
  it("takes mainnet or stokenet from the environment it is given, and nothing else", () => {
    assert.equal(readNetwork({ RADIX_NETWORK: "mainnet" }), "mainnet");
    assert.equal(readNetwork({ RADIX_NETWORK: " Stokenet " }), "stokenet");
    for (const bad of [undefined, "", "main", "mainnet2", "localnet"]) {
      assert.throws(() => readNetwork({ RADIX_NETWORK: bad }), /mainnet or stokenet/, String(bad));
    }
  });

  it("the printed summary says to record before the sheet is run again", async () => {
    const sheet = await sheetFor([player(ALICE, [reward("DAN", 100, 40)])]);
    assert.match(describeSheet(sheet, "mainnet").join("\n"), /BEFORE running this sheet again/);
    const empty = await sheetFor([]);
    assert.doesNotMatch(describeSheet(empty, "mainnet").join("\n"), /BEFORE running/);
  });
});

describe("evaluatePayoutTransaction", () => {
  const want = (address: string, units: number, resource: string | null = DAN, token = "DAN"): ExpectedDeposit => ({
    address,
    token_name: token,
    resource,
    units,
    reward_ids: [1],
  });
  const tx = (status: string, changes?: Array<[string, string, string]>) => ({
    transaction: {
      transaction_status: status,
      balance_changes: changes && {
        fungible_balance_changes: changes.map(([entity_address, resource_address, balance_change]) => ({
          entity_address,
          resource_address,
          balance_change,
        })),
      },
    },
  });

  it("accepts a committed transaction that paid everyone", () => {
    const details = tx("CommittedSuccess", [[PRIZE, DAN, "-200"], [ALICE, DAN, "100"], [BOB, DAN, "100"]]);
    assert.deepEqual(evaluatePayoutTransaction(details, [want(ALICE, 100_000_000), want(BOB, 100_000_000)]), {
      ok: true,
      deposits_checked: 2,
      unchecked_tokens: [],
    });
  });

  it("refuses anything that is not committed as a success", () => {
    for (const status of ["CommittedFailure", "Pending", "Rejected", "Unknown", undefined as unknown as string]) {
      const res = evaluatePayoutTransaction(tx(status, [[ALICE, DAN, "100"]]), [want(ALICE, 100_000_000)]);
      assert.equal(res.ok, false, String(status));
    }
    assert.equal(evaluatePayoutTransaction({}, [want(ALICE, 1)]).ok, false);
    assert.equal(evaluatePayoutTransaction(null, [want(ALICE, 1)]).ok, false);
  });

  it("refuses when a player's deposit was refunded, short, or in another coin", () => {
    const cases: Array<Array<[string, string, string]>> = [
      [[PRIZE, DAN, "0"]],
      [[ALICE, DAN, "99.999999"]],
      [[ALICE, FOX, "100"]],
      [[BOB, DAN, "100"]],
      [[ALICE, DAN, "100"], [ALICE, DAN, "-1"]],
    ];
    for (const changes of cases) {
      const res = evaluatePayoutTransaction(tx("CommittedSuccess", changes), [want(ALICE, 100_000_000)]);
      assert.equal(res.ok, false, JSON.stringify(changes));
      if (!res.ok) {
        assert.match(res.error, /did not pay 1 of 1 expected deposits/);
        assert.match(res.error, new RegExp(`reward 1: 100 DAN to ${ALICE}`));
        assert.deepEqual(res.unpaid_reward_ids, [1]);
        assert.deepEqual(res.paid_reward_ids, []);
      }
    }
  });

  it("checks every expected deposit before it answers: all the unpaid are named, and the paid are listed", () => {
    const expected: ExpectedDeposit[] = [
      { ...want(ALICE, 100_000_000), reward_ids: [4] },
      { ...want(BOB, 50_000_000), reward_ids: [2, 9] },
      { ...want(PRIZE, 10_000_000, FOX, "FOX"), reward_ids: [7] },
      { ...want(BOB, 1_000_000, null, "PEPE"), reward_ids: [8] },
    ];
    const res = evaluatePayoutTransaction(tx("CommittedSuccess", [[ALICE, DAN, "100"]]), expected);
    assert.equal(res.ok, false);
    if (res.ok) return;
    assert.match(res.error, /did not pay 2 of 3 expected deposits/);
    assert.match(res.error, new RegExp(`reward 2, 9: 50 DAN to ${BOB}`));
    assert.match(res.error, new RegExp(`reward 7: 10 FOX to ${PRIZE}`));
    assert.deepEqual(res.unpaid_reward_ids, [2, 7, 9]);
    assert.deepEqual(res.paid_reward_ids, [4], "the unchecked coin's reward 8 is in neither list");
  });

  it("refuses when the reply carries no readable balance changes", () => {
    assert.equal(evaluatePayoutTransaction(tx("CommittedSuccess"), [want(ALICE, 1)]).ok, false);
    assert.equal(
      evaluatePayoutTransaction(tx("CommittedSuccess", [[ALICE, DAN, "abc"]]), [want(ALICE, 1)]).ok,
      false
    );
  });

  it("a coin with no resource on record passes on the commit alone, and says so", () => {
    const res = evaluatePayoutTransaction(tx("CommittedSuccess"), [want(ALICE, 100_000_000, null, "PEPE")]);
    assert.deepEqual(res, { ok: true, deposits_checked: 0, unchecked_tokens: ["PEPE"] });
  });
});
