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
  buildBackupBadgeManifest, checkGateReadBack, checkOperatorBadge, checkPackage,
  checkOwnerSideBadge, checkCollectionOwnerBadge, isExactlyAnyOfTwo, EXPECTED_METHOD_AUTH, EXPECTED_ROLES, EXPECTED_RECEIVERS, isExactlyRequire, LIVE_COLLECTION, MAX_DAILY_CAP,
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
    const m = buildOperatorBadgeManifest(OWNER, MAINNET_ACCOUNTS[0], true);
    assert.match(m, new RegExp(`Some\\(Tuple\\(Some\\(Enum<2u8>\\(Enum<0u8>\\(Enum<0u8>\\(Enum<1u8>\\(Address\\("${OWNER}"\\)\\)\\)\\)\\)\\), Some\\(Enum<AccessRule::DenyAll>\\(\\)\\)\\)\\),\\s+Some\\(Tuple\\(Some\\(Enum<AccessRule::DenyAll>\\(\\)\\), Some\\(Enum<AccessRule::DenyAll>\\(\\)\\)\\)\\),`));
    assert.match(m, new RegExp(`Address\\("${MAINNET_ACCOUNTS[0]}"\\)\\s+"try_deposit_batch_or_abort"`));
    await parses(m);
  });

  it("badge manifests refuse addresses from another network", () => {
    assert.throws(() => buildOperatorBadgeManifest("resource_tdx_2_1abc", MAINNET_ACCOUNTS[0], true), /network/);
    assert.throws(() => buildOperatorBadgeManifest(OWNER, "account_tdx_2_1abc", true), /network/);
    assert.throws(() => buildBackupBadgeManifest("account_tdx_2_1abc", true), /network/);
  });

  it("backup badge parses and deposits to the named account", async () => {
    const m = buildBackupBadgeManifest(MAINNET_ACCOUNTS[1], true);
    assert.match(m, new RegExp(`Address\\("${MAINNET_ACCOUNTS[1]}"\\)`));
    await parses(m);
  });
});

// Rule and state shapes copied from a real Gateway /state/entity/details read
// of the live meme-nfts component and collection (mainnet, 2026-11-29); the
// values are what a correctly deployed gate should show.
const proof = (resource: string) => ({ type: "ProofRule", proof_rule: { type: "Require", requirement: { type: "Resource", resource } } });
const requireRule = (resource: string) => ({ type: "Protected", access_rule: proof(resource) });
const anyOf = (...rs: string[]) => ({ type: "Protected", access_rule: { type: "AnyOf", access_rules: rs.map(proof) } });
const entry = (name: string, explicit_rule: unknown) => ({
  role_key: { module: "Main", name }, assignment: { explicit_rule, resolution: "Explicit" }, updater_roles: [{ module: "Main", name: "_owner_" }],
});

describe("rule shape helpers", () => {
  it("match exactly, not supersets", () => {
    assert.equal(isExactlyRequire(requireRule(OWNER), OWNER), true);
    assert.equal(isExactlyRequire(anyOf(OWNER, XRD), OWNER), false);
    assert.equal(isExactlyAnyOfTwo(anyOf(OWNER, XRD), XRD, OWNER), true);
    assert.equal(isExactlyAnyOfTwo(anyOf(OWNER, XRD, OTHER), OWNER, XRD), false);
    assert.equal(isExactlyAnyOfTwo({ type: "Protected", access_rule: { type: "AllOf", access_rules: [proof(OWNER), proof(XRD)] } }, OWNER, XRD), false);
    assert.equal(isExactlyAnyOfTwo(anyOf(OWNER, OWNER), OWNER, XRD), false);
  });
});

describe("checkGateReadBack", () => {
  const inputs = readGateInputs(ENV, true);
  const good = {
    address: "component_rdx1gate",
    details: {
      type: "Component",
      package_address: PACKAGE,
      blueprint_name: "MemeGridMintGate",
      role_assignments: {
        owner: { rule: anyOf(OWNER, XRD), updater: "Owner" },
        entries: [entry("operator", requireRule(OTHER)), entry("pauser", { type: "DenyAll" })],
      },
      state: {
        kind: "Tuple",
        type_name: "MemeGridMintGate",
        fields: [
          { kind: "Reference", type_name: "NonFungibleResourceManager", field_name: "collection", value: LIVE_COLLECTION },
          { kind: "U32", field_name: "daily_cap", value: "20" },
          { kind: "I64", field_name: "day", value: "20786" },
          { kind: "U32", field_name: "minted_today", value: "0" },
          { kind: "U64", field_name: "total_minted", value: "0" },
          { kind: "Bool", field_name: "paused", value: true },
        ],
      },
    },
  };

  it("passes a gate deployed as asked", () => {
    const r = checkGateReadBack(good, inputs, PACKAGE);
    assert.equal(r.ok, true, r.lines.join("\n"));
  });

  it("fails look-alikes and wrong settings, including superset rules", () => {
    const clone = () => JSON.parse(JSON.stringify(good));
    const cases: Array<[string, (g: any) => void]> = [
      ["other package", (g) => { g.details.package_address = "package_rdx1other"; }],
      ["other blueprint", (g) => { g.details.blueprint_name = "LookAlike"; }],
      ["fixed owner", (g) => { g.details.role_assignments.owner.updater = "None"; }],
      ["owner superset", (g) => { g.details.role_assignments.owner.rule = anyOf(OWNER, XRD, OTHER); }],
      ["owner AllOf", (g) => { g.details.role_assignments.owner.rule.access_rule.type = "AllOf"; }],
      ["owner one badge", (g) => { g.details.role_assignments.owner.rule = requireRule(OWNER); }],
      ["operator superset", (g) => { g.details.role_assignments.entries[0] = entry("operator", anyOf(OTHER, XRD)); }],
      ["operator wrong", (g) => { g.details.role_assignments.entries[0] = entry("operator", requireRule(XRD)); }],
      ["pauser set", (g) => { g.details.role_assignments.entries[1] = entry("pauser", requireRule(XRD)); }],
      ["other collection", (g) => { g.details.state.fields[0].value = OTHER; }],
      ["unnamed fields", (g) => { for (const f of g.details.state.fields) delete f.field_name; }],
      ["unpaused", (g) => { g.details.state.fields[5].value = false; }],
      ["wrong cap", (g) => { g.details.state.fields[1].value = "1000"; }],
    ];
    for (const [label, mutate] of cases) {
      const g = clone();
      mutate(g);
      assert.equal(checkGateReadBack(g, inputs, PACKAGE).ok, false, label);
    }
  });
});

describe("badge and package checks", () => {
  const badge = (over: Record<string, unknown> = {}) => ({
    details: {
      type: "FungibleResource",
      total_supply: "1",
      role_assignments: {
        entries: [
          entry("withdrawer", { type: "DenyAll" }),
          entry("withdrawer_updater", { type: "DenyAll" }),
          entry("recaller", requireRule(OWNER)),
          entry("recaller_updater", { type: "DenyAll" }),
        ],
      },
      ...over,
    },
  });

  it("accepts the hardened operator badge recipe", () => {
    const r = checkOperatorBadge(badge(), OWNER);
    assert.equal(r.ok, true, r.lines.join("\n"));
  });

  it("refuses a plain movable badge, extra supply, or a recaller other than the owner badge", () => {
    // The live raw minter badge's real roles: withdrawer AllowAll, recaller DenyAll.
    const plain = badge({ role_assignments: { entries: [
      entry("withdrawer", { type: "AllowAll" }), entry("withdrawer_updater", { type: "DenyAll" }),
      entry("recaller", { type: "DenyAll" }), entry("recaller_updater", { type: "DenyAll" }),
    ] } });
    assert.equal(checkOperatorBadge(plain, OWNER).ok, false);
    assert.equal(checkOperatorBadge(badge({ total_supply: "2" }), OWNER).ok, false);
    assert.equal(checkOperatorBadge(badge(), XRD).ok, false);
    const recallUpdatable = badge();
    (recallUpdatable.details.role_assignments.entries[3] as any).assignment.explicit_rule = requireRule(OWNER);
    assert.equal(checkOperatorBadge(recallUpdatable, OWNER).ok, false);
  });

  it("owner-side badges need supply 1 or 2 and minting locked off (as the live owner badge reads)", () => {
    const locked = [entry("minter", { type: "DenyAll" }), entry("minter_updater", { type: "DenyAll" })];
    const ob = (total_supply: string, entries = locked) => ({ details: { total_supply, role_assignments: { entries } } });
    assert.equal(checkOwnerSideBadge(ob("1"), "x").ok, true);
    assert.equal(checkOwnerSideBadge(ob("1000"), "x").ok, false);
    assert.equal(checkOwnerSideBadge(ob("1", [entry("minter", requireRule(XRD)), entry("minter_updater", { type: "DenyAll" })]), "x").ok, false);
    assert.equal(checkOwnerSideBadge(ob("1", [entry("minter", { type: "DenyAll" }), entry("minter_updater", requireRule(XRD))]), "x").ok, false);
  });
});

describe("checkPackage (code and definition)", () => {
  const HASH = "ab".repeat(32);
  const roleProtected = (...allowed_roles: string[]) => ({ type: "RoleProtected", allowed_roles });
  // Shape of a Gateway package item, from the live meme-nfts package (2026-11-29).
  const good = () => ({
    details: {
      type: "Package",
      codes: { total_count: 1, items: [{ vm_type: "ScryptoV1", code_hash_hex: HASH }] },
      blueprints: {
        total_count: 1,
        items: [{
          name: "MemeGridMintGate",
          version: "1.0.0",
          auth_template: {
            method_roles: {
              roles: { operator: { updater_roles: ["_owner_"] }, pauser: { updater_roles: ["_owner_"] } },
              role_specification: "Normal",
              method_accessibility_map: {
                mint: roleProtected("operator"),
                pause: roleProtected("pauser", "_owner_"),
                unpause: roleProtected("_owner_"),
                set_daily_cap: roleProtected("_owner_"),
                set_entry: roleProtected("_owner_"),
                remove_entry: roleProtected("_owner_"),
                status: { type: "Public" },
                get_entry: { type: "Public" },
              },
            },
            method_auth_type: "StaticRoleDefinition",
            function_auth_type: "AllowAll",
            function_access_rules: null,
          },
          auth_template_is_locked: true,
          royalty_config: { is_enabled: false },
          royalty_config_is_locked: true,
          definition: {
            hook_exports: [],
            function_exports: Object.fromEntries(Object.keys(EXPECTED_RECEIVERS).map((n) => [n, { code_hash: HASH, export_name: `MemeGridMintGate_${n}` }])),
            interface: {
              features: [],
              is_transient: false,
              outer_blueprint: null,
              functions: Object.fromEntries(Object.entries(EXPECTED_RECEIVERS).map(([n, r]) => [n, {
                receiver_info: r === null ? null : { receiver: r, reference_type: { normal: true, raw_bits: 1, direct_access: false } },
              }])),
            },
          },
        }],
      },
    },
  });

  it("passes the CI wasm with the blueprint's own definition", () => {
    const r = checkPackage(good(), HASH);
    assert.equal(r.ok, true, r.lines.join("\n"));
  });

  it("fails other code, and the CI wasm with a doctored definition", () => {
    const bp = (g: any) => g.details.blueprints.items[0];
    const map = (g: any) => bp(g).auth_template.method_roles.method_accessibility_map;
    const cases: Array<[string, (g: any) => void, string?]> = [
      ["other code", () => {}, "cd".repeat(32)],
      ["mint public", (g) => { map(g).mint = { type: "Public" }; }],
      ["set_daily_cap public", (g) => { map(g).set_daily_cap = { type: "Public" }; }],
      ["mint also owner", (g) => { map(g).mint = roleProtected("operator", "_owner_"); }],
      ["unpause to pauser", (g) => { map(g).unpause = roleProtected("pauser", "_owner_"); }],
      ["extra method", (g) => { map(g).drain = { type: "Public" }; }],
      ["missing method", (g) => { delete map(g).status; }],
      ["extra role", (g) => { bp(g).auth_template.method_roles.roles.admin = { updater_roles: ["_owner_"] }; }],
      ["role self-updatable", (g) => { bp(g).auth_template.method_roles.roles.operator.updater_roles = ["operator"]; }],
      ["template unlocked", (g) => { bp(g).auth_template_is_locked = false; }],
      ["dynamic auth", (g) => { bp(g).auth_template.method_auth_type = "AllowAll"; }],
      ["royalties on", (g) => { bp(g).royalty_config = { is_enabled: true }; }],
      ["royalties unlocked", (g) => { bp(g).royalty_config_is_locked = false; }],
      ["two blueprints", (g) => { g.details.blueprints.items.push({ name: "Other" }); g.details.blueprints.total_count = 2; }],
      ["other blueprint", (g) => { bp(g).name = "LookAlike"; }],
      // Routing: the engine checks only that a named export exists.
      ["status runs the mint export", (g) => { bp(g).definition.function_exports.status.export_name = "MemeGridMintGate_mint"; bp(g).definition.interface.functions.status.receiver_info.receiver = "SelfRefMut"; }],
      ["unpause runs set_daily_cap", (g) => { bp(g).definition.function_exports.unpause.export_name = "MemeGridMintGate_set_daily_cap"; }],
      ["export in other code", (g) => { bp(g).definition.function_exports.mint.code_hash = "cd".repeat(32); }],
      ["extra exported function", (g) => { bp(g).definition.function_exports.drain = { code_hash: HASH, export_name: "MemeGridMintGate_mint" }; }],
      ["receiver changed", (g) => { bp(g).definition.interface.functions.get_entry.receiver_info.receiver = "SelfRefMut"; }],
      ["direct access", (g) => { bp(g).definition.interface.functions.mint.receiver_info.reference_type.direct_access = true; }],
      ["instantiate as method", (g) => { bp(g).definition.interface.functions.instantiate.receiver_info = { receiver: "SelfRef", reference_type: { normal: true, direct_access: false } }; }],
      ["hook added", (g) => { bp(g).definition.hook_exports = [{ hook: "OnVirtualize" }]; }],
      ["feature added", (g) => { bp(g).definition.interface.features = ["x"]; }],
      ["transient", (g) => { bp(g).definition.interface.is_transient = true; }],
      ["outer blueprint", (g) => { bp(g).definition.interface.outer_blueprint = "Other"; }],
    ];
    for (const [label, mutate, hash] of cases) {
      const g = good();
      mutate(g);
      assert.equal(checkPackage(g, hash ?? HASH).ok, false, label);
    }
  });
});

describe("MAX_DAILY_CAP", () => {
  it("matches the blueprint's constant", () => {
    const src = fs.readFileSync(path.join(__dirname, "../../../../scrypto/meme-mint-gate/src/lib.rs"), "utf8");
    const m = src.match(/pub const MAX_DAILY_CAP: u32 = ([\d_]+);/);
    assert.ok(m, "MAX_DAILY_CAP not found in the blueprint");
    assert.equal(Number(m![1].replace(/_/g, "")), MAX_DAILY_CAP);
  });
});

describe("checkCollectionOwnerBadge", () => {
  // Shape of the live collection's minter_updater entry (Gateway read, 2026-11-29).
  const collection = { details: { role_assignments: { entries: [entry("minter_updater", requireRule(OWNER))] } } };
  it("accepts the collection's minter_updater badge and refuses any other", () => {
    assert.equal(checkCollectionOwnerBadge(collection, OWNER).ok, true);
    assert.equal(checkCollectionOwnerBadge(collection, XRD).ok, false);
    assert.equal(checkCollectionOwnerBadge({ details: {} }, OWNER).ok, false);
  });
});

describe("EXPECTED_METHOD_AUTH", () => {
  it("matches enable_method_auth! in the blueprint source", () => {
    const src = fs.readFileSync(path.join(__dirname, "../../../../scrypto/meme-mint-gate/src/lib.rs"), "utf8");
    const block = src.slice(src.indexOf("enable_method_auth!"), src.indexOf("struct MemeGridMintGate"));
    const methods = block.slice(block.indexOf("methods {"));
    const parsed: Record<string, "Public" | string[]> = {};
    for (const m of methods.matchAll(/(\w+)\s*=>\s*(PUBLIC|restrict_to:\s*\[([^\]]*)\])\s*;/g)) {
      parsed[m[1]] = m[2] === "PUBLIC" ? "Public" : m[3].split(",").map((r) => r.trim()).filter(Boolean).map((r) => (r === "OWNER" ? "_owner_" : r));
    }
    assert.deepEqual(parsed, EXPECTED_METHOD_AUTH);
    const roles = [...block.slice(block.indexOf("roles {"), block.indexOf("methods {")).matchAll(/(\w+)\s*=>\s*updatable_by:\s*\[OWNER\]/g)].map((m) => m[1]);
    assert.deepEqual(roles.sort(), [...EXPECTED_ROLES].sort());
  });

  it("EXPECTED_RECEIVERS matches every pub fn's receiver in the blueprint source", () => {
    const src = fs.readFileSync(path.join(__dirname, "../../../../scrypto/meme-mint-gate/src/lib.rs"), "utf8");
    const impl = src.slice(src.indexOf("impl MemeGridMintGate"));
    const parsed: Record<string, null | string> = {};
    for (const m of impl.matchAll(/pub fn (\w+)\s*\(\s*(&mut self|&self)?/g)) {
      parsed[m[1]] = m[2] === "&mut self" ? "SelfRefMut" : m[2] === "&self" ? "SelfRef" : null;
    }
    assert.deepEqual(parsed, EXPECTED_RECEIVERS);
  });
});
