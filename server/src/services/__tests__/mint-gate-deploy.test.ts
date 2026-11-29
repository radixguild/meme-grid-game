/**
 * Step-3 helpers (mint-gate-deploy.ts): input checks, artifact checksums,
 * manifest text that parses, and the post-instantiate read-back check.
 * No network, no signing.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { createHash } from "crypto";
import { RadixEngineToolkit, NetworkId } from "@radixdlt/radix-engine-toolkit";
import {
  readGateInputs, loadGateArtifacts, buildInstantiateManifest, buildOperatorBadgeManifest,
  buildBackupBadgeManifest, checkGateReadBack, LIVE_COLLECTION,
} from "../mint-gate-deploy";
import { MAINNET_ACCOUNTS } from "../../__tests__/fixtures/addresses";

// Real public mainnet resources, used only for checksum-valid addresses. The
// collection is the live one; the "badges" below are NOT the roles they are
// assigned here (they are other public resources from SECURITY.md / the review).
const OWNER = "resource_rdx1thsd3yggc8upqh3eent2l8tlre6jescjflqxln87rl2uu079vejyew";
const XRD = "resource_rdx1tknxxxxxxxxxradxrdxxxxxxxxx009923554798xxxxxxxxxradxrd";
const OTHER = "resource_rdx1t4trlp2hwzlt60g9g2mfwetlpt62zqg2kxl6hdsmvl7tq63y6sdrl7";
const PACKAGE = "package_rdx1pkgxxxxxxxxxfaucetxxxxxxxxx000034355863xxxxxxxxxfaucet";

const ENV = {
  GATE_COLLECTION: LIVE_COLLECTION,
  GATE_OWNER_BADGE: OWNER,
  GATE_BACKUP_BADGE: XRD,
  GATE_OPERATOR_BADGE: OTHER,
  GATE_DAILY_CAP: "20",
};

async function parses(manifest: string) {
  const r = await RadixEngineToolkit.Instructions.convert({ kind: "String", value: manifest }, NetworkId.Mainnet, "Parsed");
  assert.equal(r.kind, "Parsed");
}

describe("readGateInputs", () => {
  it("accepts a valid mainnet set", () => {
    assert.deepEqual(readGateInputs(ENV, true), {
      collection: LIVE_COLLECTION, ownerBadge: OWNER, backupBadge: XRD, operatorBadge: OTHER, dailyCap: 20,
    });
  });

  it("refuses overlaps, a non-live collection on mainnet, a bad cap and wrong-network addresses", () => {
    const bad: Array<[Record<string, string>, RegExp]> = [
      [{ ...ENV, GATE_BACKUP_BADGE: OWNER }, /must differ/],
      [{ ...ENV, GATE_OPERATOR_BADGE: OWNER }, /OPERATOR_BADGE must differ/],
      [{ ...ENV, GATE_OPERATOR_BADGE: XRD }, /OPERATOR_BADGE must differ/],
      [{ ...ENV, GATE_COLLECTION: OTHER, GATE_OPERATOR_BADGE: LIVE_COLLECTION }, /live collection/],
      [{ ...ENV, GATE_DAILY_CAP: "1001" }, /DAILY_CAP/],
      [{ ...ENV, GATE_DAILY_CAP: "" }, /DAILY_CAP/],
      [{ ...ENV, GATE_DAILY_CAP: "1.5" }, /DAILY_CAP/],
      [{ ...ENV, GATE_OWNER_BADGE: "resource_tdx_2_1abc" }, /GATE_OWNER_BADGE/],
      [{ ...ENV, GATE_OWNER_BADGE: "" }, /GATE_OWNER_BADGE/],
    ];
    for (const [env, re] of bad) assert.throws(() => readGateInputs(env, true), re, JSON.stringify(env));
  });
});

describe("loadGateArtifacts", () => {
  function dirWith(sums: (w: string, r: string) => string) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-art-"));
    fs.writeFileSync(path.join(dir, "meme_mint_gate.wasm"), "wasm-bytes");
    fs.writeFileSync(path.join(dir, "meme_mint_gate.rpd"), "rpd-bytes");
    const h = (s: string) => createHash("sha256").update(s).digest("hex");
    fs.writeFileSync(path.join(dir, "SHA256SUMS"), sums(h("wasm-bytes"), h("rpd-bytes")));
    return dir;
  }

  it("accepts files matching SHA256SUMS (sha256sum output format)", () => {
    const dir = dirWith((w, r) => `${"0".repeat(64)}  meme_token.wasm\n${w}  meme_mint_gate.wasm\n${r}  meme_mint_gate.rpd\n`);
    assert.equal(loadGateArtifacts(dir).wasm.toString(), "wasm-bytes");
  });

  it("refuses a mismatch or a missing line", () => {
    assert.throws(() => loadGateArtifacts(dirWith((w) => `${w}  meme_mint_gate.wasm\n${"1".repeat(64)}  meme_mint_gate.rpd\n`)), /does not match/);
    assert.throws(() => loadGateArtifacts(dirWith((w) => `${w}  meme_mint_gate.wasm\n`)), /no line/);
  });
});

describe("manifests", () => {
  it("instantiate passes the five arguments in blueprint order and parses", async () => {
    const m = buildInstantiateManifest(PACKAGE, readGateInputs(ENV, true));
    assert.match(m, new RegExp(`"MemeGridMintGate"\\s+"instantiate"\\s+Address\\("${LIVE_COLLECTION}"\\)\\s+Address\\("${OWNER}"\\)\\s+Address\\("${XRD}"\\)\\s+Address\\("${OTHER}"\\)\\s+20u32;`));
    assert.doesNotMatch(m, /lock_fee/);
    await parses(m);
  });

  it("operator badge: no withdraw, owner recall, both locked; deposits to the server account; parses", async () => {
    const m = buildOperatorBadgeManifest(OWNER, MAINNET_ACCOUNTS[0]);
    assert.match(m, new RegExp(`Some\\(Tuple\\(Some\\(Enum<2u8>\\(Enum<0u8>\\(Enum<0u8>\\(Enum<1u8>\\(Address\\("${OWNER}"\\)\\)\\)\\)\\)\\), Some\\(Enum<AccessRule::DenyAll>\\(\\)\\)\\)\\),\\s+Some\\(Tuple\\(Some\\(Enum<AccessRule::DenyAll>\\(\\)\\), Some\\(Enum<AccessRule::DenyAll>\\(\\)\\)\\)\\),`));
    assert.match(m, new RegExp(`Address\\("${MAINNET_ACCOUNTS[0]}"\\)\\s+"try_deposit_batch_or_abort"`));
    await parses(m);
  });

  it("backup badge parses and deposits to the named account", async () => {
    const m = buildBackupBadgeManifest(MAINNET_ACCOUNTS[1]);
    assert.match(m, new RegExp(`Address\\("${MAINNET_ACCOUNTS[1]}"\\)`));
    await parses(m);
  });
});

describe("checkGateReadBack", () => {
  const inputs = readGateInputs(ENV, true);
  const good = {
    details: {
      role_assignments: {
        owner: { rule: { type: "Protected", access_rule: { proofs: [OWNER, XRD] } }, updater: "Owner" },
        entries: [{ role_key: { module: "Main", name: "operator" }, assignment: { explicit_rule: { badge: OTHER } } }],
      },
      state: {
        kind: "Tuple",
        fields: [
          { kind: "U32", field_name: "daily_cap", value: "20" },
          { kind: "I64", field_name: "day", value: "20786" },
          { kind: "U32", field_name: "minted_today", value: "0" },
          { kind: "Bool", field_name: "paused", value: true },
        ],
      },
    },
  };

  it("passes a gate deployed as asked", () => {
    const r = checkGateReadBack(good, inputs);
    assert.equal(r.ok, true, r.lines.join("\n"));
  });

  it("fails a fixed owner role, a wrong operator, unnamed fields, unpaused or a wrong cap", () => {
    const clone = () => JSON.parse(JSON.stringify(good));
    const cases: Array<(g: any) => void> = [
      (g) => { g.details.role_assignments.owner.updater = "None"; },
      (g) => { g.details.role_assignments.owner.rule = { proofs: [OWNER] }; },
      (g) => { g.details.role_assignments.entries[0].assignment = { badge: XRD }; },
      (g) => { for (const f of g.details.state.fields) delete f.field_name; },
      (g) => { g.details.state.fields[3].value = false; },
      (g) => { g.details.state.fields[0].value = "1000"; },
    ];
    for (const mutate of cases) {
      const g = clone();
      mutate(g);
      assert.equal(checkGateReadBack(g, inputs).ok, false, mutate.toString());
    }
  });
});
