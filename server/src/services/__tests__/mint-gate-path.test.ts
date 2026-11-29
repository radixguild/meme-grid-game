/**
 * NFT_MINT_VIA_GATE: the worker mints through the mint-gate component
 * (scrypto/meme-mint-gate, docs/MINT-GATE.md) instead of straight off the
 * resource with the raw minter badge.
 *
 * Pins: the flag is off unless set to "1"/"true"; when on with missing or
 * malformed addresses it fails closed (no fallback to the raw badge); the gate
 * manifest parses with the Radix Engine Toolkit; and the gate's local id equals
 * buildNftLocalId for every catalog key, so ids do not change when the flag flips.
 */
import "./fixtures/mainnet-signer-account"; // first: signer.ts reads it at import time

import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { RadixEngineToolkit, NetworkId } from "@radixdlt/radix-engine-toolkit";
import { getMintPath, buildGateMintManifest, buildNftLocalId, gateHoldFromState, classifyGateFailure } from "../nft-minter";
import { NFT_CATALOG } from "../../game/nfts";
import { MAINNET_ACCOUNTS } from "../../__tests__/fixtures/addresses";
import { nftMinterRequired } from "../../config/env";

// ⚠️ NOT a gate and NOT an operator badge. These are real, public mainnet
// addresses (the live meme-nfts component and the live collection resource),
// used ONLY because the toolkit's parse needs addresses with a valid checksum.
// Never copy them into NFT_MINT_GATE_COMPONENT / NFT_MINT_OPERATOR_BADGE.
// Nothing is submitted.
const GATE = "component_rdx1cq9z0p42ndk4ckvpha3tu3g7h2fr4k373htcmfl4d6zvgjl8s028wv";
const OPERATOR_BADGE = "resource_rdx1n2mt0t39c2ky2r99t39e78f9zmn8kxyngewutzrfmlku0sl0qv6gsf";
const PLAYER = MAINNET_ACCOUNTS[0];

const ENV_KEYS = ["NFT_MINT_VIA_GATE", "NFT_MINT_GATE_COMPONENT", "NFT_MINT_OPERATOR_BADGE"] as const;
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

function setGateEnv(flag: string | undefined, gate = GATE, badge = OPERATOR_BADGE) {
  if (flag === undefined) delete process.env.NFT_MINT_VIA_GATE;
  else process.env.NFT_MINT_VIA_GATE = flag;
  process.env.NFT_MINT_GATE_COMPONENT = gate;
  process.env.NFT_MINT_OPERATOR_BADGE = badge;
}

describe("getMintPath", () => {
  it("is the resource path when the flag is unset or explicitly off", () => {
    for (const flag of [undefined, "", "0", "false", " FALSE "]) {
      setGateEnv(flag);
      assert.deepEqual(getMintPath(), { mode: "resource" }, `flag ${JSON.stringify(flag)}`);
    }
  });

  it("treats an unrecognised flag value as misconfigured, not as off", () => {
    for (const flag of ["yes", "on", "enabled", "2"]) {
      setGateEnv(flag);
      assert.equal(getMintPath().mode, "misconfigured", `flag ${JSON.stringify(flag)}`);
    }
  });

  it("is the gate path for 1 or true with both addresses", () => {
    for (const flag of ["1", "true", " TRUE "]) {
      setGateEnv(flag);
      assert.deepEqual(getMintPath(), { mode: "gate", gate: GATE, operatorBadge: OPERATOR_BADGE });
    }
  });

  it("fails closed when the flag is on and an address is missing or malformed", () => {
    for (const [gate, badge] of [
      ["", OPERATOR_BADGE],
      [GATE, ""],
      ["account_rdx1abc", OPERATOR_BADGE],
      [GATE, "component_rdx1abc"],
      [`${GATE}"`, OPERATOR_BADGE],
      // stokenet addresses on a mainnet server
      ["component_tdx_2_1cq9z0p42ndk4ckvpha3tu3g7h2fr4k373htcmfl4d6zvgjl8s028wv", OPERATOR_BADGE],
      [GATE, "resource_tdx_2_1n2mt0t39c2ky2r99t39e78f9zmn8kxyngewutzrfmlku0sl0qv6gsf"],
    ]) {
      setGateEnv("1", gate, badge);
      assert.equal(getMintPath().mode, "misconfigured", `${gate} / ${badge}`);
    }
  });
});

describe("buildGateMintManifest", () => {
  it("proves the operator badge and calls the gate's mint with recipient, key and u64 unlock id", () => {
    const m = buildGateMintManifest(GATE, OPERATOR_BADGE, PLAYER, "first_grid", 42);
    assert.match(m, new RegExp(`"create_proof_of_amount"\\s+Address\\("${OPERATOR_BADGE}"\\)\\s+Decimal\\("1"\\);`));
    assert.match(m, new RegExp(`Address\\("${GATE}"\\)\\s+"mint"\\s+Address\\("${PLAYER}"\\)\\s+"first_grid"\\s+42u64;`));
    assert.doesNotMatch(m, /MINT_NON_FUNGIBLE/, "the gate path never mints off the resource");
  });

  it("parses as a mainnet manifest", async () => {
    const m = buildGateMintManifest(GATE, OPERATOR_BADGE, PLAYER, "meme_lord", 9007199254740991);
    const parsed = await RadixEngineToolkit.Instructions.convert(
      { kind: "String", value: m },
      NetworkId.Mainnet,
      "Parsed",
    );
    assert.equal(parsed.kind, "Parsed");
    assert.equal((parsed.value as unknown[]).length, 2);
  });

  it("accepts every catalog key, and the gate's id matches buildNftLocalId for each", () => {
    for (const { key } of NFT_CATALOG) {
      assert.doesNotThrow(() => buildGateMintManifest(GATE, OPERATOR_BADGE, PLAYER, key, 123), key);
      // The gate builds "<key>_<unlock_id>" on-chain.
      assert.equal(`${key}_123`, buildNftLocalId(key, 123), key);
    }
  });

  it("refuses inputs the gate would refuse, before any fee is spent", () => {
    assert.throws(() => buildGateMintManifest(GATE, OPERATOR_BADGE, "guest_abc", "first_grid", 1), /recipient/);
    assert.throws(() => buildGateMintManifest(GATE, OPERATOR_BADGE, PLAYER, "First-Grid", 1), /key/);
    assert.throws(() => buildGateMintManifest(GATE, OPERATOR_BADGE, PLAYER, 'x" ; CALL_METHOD', 1), /key/);
    assert.throws(() => buildGateMintManifest(GATE, OPERATOR_BADGE, PLAYER, "k".repeat(41), 1), /key/);
    assert.throws(() => buildGateMintManifest(GATE, OPERATOR_BADGE, PLAYER, "first_grid", -1), /unlock id/);
    assert.throws(() => buildGateMintManifest(GATE, OPERATOR_BADGE, PLAYER, "first_grid", 1.5), /unlock id/);
  });
});

describe("gateHoldFromState", () => {
  // Shape of the Gateway's programmatic SBOR JSON for a component state tuple.
  const NOW = new Date("2026-11-29T12:00:00Z");
  const TODAY = Math.floor(NOW.getTime() / 86_400_000);
  function state(o: { paused?: unknown; daily_cap?: string; day?: string; minted_today?: string }) {
    const f = { paused: false, daily_cap: "3", day: String(TODAY), minted_today: "0", ...o };
    return {
      kind: "Tuple",
      fields: [
        { kind: "Reference", field_name: "collection", value: "resource_rdx1x" },
        { kind: "U32", field_name: "daily_cap", value: f.daily_cap },
        { kind: "I64", field_name: "day", value: f.day },
        { kind: "U32", field_name: "minted_today", value: f.minted_today },
        { kind: "U64", field_name: "total_minted", value: "0" },
        { kind: "Bool", field_name: "paused", value: f.paused },
      ],
    };
  }

  it("does not hold an open gate under its cap", () => {
    assert.deepEqual(gateHoldFromState(state({ minted_today: "2" }), NOW), { hold: false });
  });

  it("holds while paused", () => {
    assert.equal(gateHoldFromState(state({ paused: true }), NOW).hold, true);
  });

  it("holds when today's cap is used up, and not once the UTC day has rolled", () => {
    assert.equal(gateHoldFromState(state({ minted_today: "3" }), NOW).hold, true);
    assert.equal(gateHoldFromState(state({ minted_today: "3", day: String(TODAY - 1) }), NOW).hold, false);
  });

  it("holds when the cap is 0", () => {
    assert.equal(gateHoldFromState(state({ daily_cap: "0" }), NOW).hold, true);
  });

  it("fails closed on an unreadable state", () => {
    for (const bad of [
      undefined, null, {}, { fields: "x" },
      state({ paused: "false" }), state({ daily_cap: "x" }),
      state({ day: "" }), state({ minted_today: "" }), state({ daily_cap: "1.5" }),
    ]) {
      assert.equal(gateHoldFromState(bad, NOW).hold, true, JSON.stringify(bad));
    }
  });
});

describe("classifyGateFailure", () => {
  // Constructed status bodies (not recorded from mainnet): the engine's panic
  // text inside a CommittedFailure status, as the Gateway's error_message.
  const failure = (msg: string) =>
    JSON.stringify({ status: "CommittedFailure", intent_status: "CommittedFailure", error_message: msg });

  it("treats pause and cap refusals as holds", () => {
    assert.equal(classifyGateFailure(failure('ApplicationError(PanicMessage("MintGate: paused @ lib.rs"))')), "hold");
    assert.equal(classifyGateFailure(failure('PanicMessage("MintGate: daily cap reached")')), "hold");
  });

  it("treats a role refusal as auth (stop the worker)", () => {
    assert.equal(classifyGateFailure(failure('SystemModuleError(AuthError(Unauthorized(...operator...)))')), "auth");
  });

  it("leaves a row's own failure alone", () => {
    assert.equal(classifyGateFailure(failure('PanicMessage("MintGate: local id already minted")')), null);
    assert.equal(classifyGateFailure(failure('PanicMessage("MintGate: game_key is not allowlisted")')), null);
    assert.equal(classifyGateFailure(failure("")), null);
  });
});

describe("nftMinterRequired (worker start check follows the mint path)", () => {
  it("resource path needs the raw-badge pair; gate path needs the gate pair only", () => {
    for (const flag of [undefined, "", "0", "false"]) {
      setGateEnv(flag);
      assert.deepEqual(nftMinterRequired(), ["NFT_RESOURCE", "NFT_MINTER_BADGE"], String(flag));
    }
    for (const flag of ["1", "true"]) {
      setGateEnv(flag);
      assert.deepEqual(nftMinterRequired(), ["NFT_MINT_GATE_COMPONENT", "NFT_MINT_OPERATOR_BADGE"], flag);
    }
  });

  it("an unrecognised flag requires nothing, so the worker starts and logs it as misconfigured", () => {
    setGateEnv("on");
    assert.deepEqual(nftMinterRequired(), []);
    assert.equal(getMintPath().mode, "misconfigured");
  });
});
