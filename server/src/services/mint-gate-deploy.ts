/**
 * Pure helpers for step 3 of docs/MINT-GATE.md (publish + instantiate the
 * mint gate). No network, no signing, no side effects at import: the runnable
 * script is deploy-mint-gate.ts. Kept apart so the input checks and manifest
 * text are tested.
 */

import fs from "fs";
import path from "path";
import { createHash } from "crypto";

/** The live achievement collection (SECURITY.md, "Open risks"). */
export const LIVE_COLLECTION = "resource_rdx1n2mt0t39c2ky2r99t39e78f9zmn8kxyngewutzrfmlku0sl0qv6gsf";

/** Must match `MAX_DAILY_CAP` in scrypto/meme-mint-gate/src/lib.rs (a test reads it from there). */
export const MAX_DAILY_CAP = 1_000;

export interface GateInputs {
  collection: string;
  ownerBadge: string;
  backupBadge: string;
  operatorBadge: string;
  dailyCap: number;
}

/**
 * Read and check the instantiate arguments from env. Throws with a message
 * naming the variable. The same checks the blueprint makes at instantiate,
 * plus: addresses on this network, and on mainnet the collection must be the
 * live one.
 */
export function readGateInputs(env: Record<string, string | undefined>, isMainnet: boolean): GateInputs {
  const net = isMainnet ? "rdx" : "tdx_2_";
  const resource = (name: string): string => {
    const v = (env[name] ?? "").trim();
    if (!new RegExp(`^resource_${net}1[a-z0-9]+$`).test(v)) {
      throw new Error(`${name} must be a resource address on ${isMainnet ? "mainnet" : "stokenet"} (got ${v ? `"${v.slice(0, 24)}…"` : "nothing"})`);
    }
    return v;
  };

  const collection = resource("GATE_COLLECTION");
  const ownerBadge = resource("GATE_OWNER_BADGE");
  const backupBadge = resource("GATE_BACKUP_BADGE");
  const operatorBadge = resource("GATE_OPERATOR_BADGE");

  const capRaw = (env.GATE_DAILY_CAP ?? "").trim();
  if (!/^\d{1,4}$/.test(capRaw) || Number(capRaw) > MAX_DAILY_CAP) {
    throw new Error(`GATE_DAILY_CAP must be a whole number from 0 to ${MAX_DAILY_CAP}`);
  }
  const dailyCap = Number(capRaw);

  if (isMainnet && collection !== LIVE_COLLECTION) {
    throw new Error(`GATE_COLLECTION must be the live collection ${LIVE_COLLECTION} on mainnet`);
  }
  if (ownerBadge === backupBadge) throw new Error("GATE_OWNER_BADGE and GATE_BACKUP_BADGE must differ");
  if (operatorBadge === ownerBadge || operatorBadge === backupBadge) {
    throw new Error("GATE_OPERATOR_BADGE must differ from the owner and backup badges");
  }
  if ([ownerBadge, backupBadge, operatorBadge].includes(collection)) {
    throw new Error("GATE_COLLECTION cannot also be a badge");
  }
  return { collection, ownerBadge, backupBadge, operatorBadge, dailyCap };
}

export interface GateArtifacts {
  wasm: Buffer;
  rpd: Buffer;
  wasmSha256: string;
  rpdSha256: string;
}

/**
 * Load meme_mint_gate.wasm/.rpd from a CI artifact directory and check both
 * against its SHA256SUMS (as scrypto-build.yml writes it). Throws on a missing
 * file, a missing line or a mismatch.
 */
export function loadGateArtifacts(dir: string): GateArtifacts {
  const read = (name: string) => {
    const p = path.join(dir, name);
    if (!fs.existsSync(p)) throw new Error(`missing ${p}`);
    return fs.readFileSync(p);
  };
  const sums = new Map<string, string>();
  for (const line of read("SHA256SUMS").toString("utf8").split("\n")) {
    const m = line.trim().match(/^([0-9a-f]{64})\s+\*?(\S+)$/);
    if (m) sums.set(m[2], m[1]);
  }
  const wasm = read("meme_mint_gate.wasm");
  const rpd = read("meme_mint_gate.rpd");
  const wasmSha256 = createHash("sha256").update(wasm).digest("hex");
  const rpdSha256 = createHash("sha256").update(rpd).digest("hex");
  for (const [name, actual] of [["meme_mint_gate.wasm", wasmSha256], ["meme_mint_gate.rpd", rpdSha256]] as const) {
    const expected = sums.get(name);
    if (!expected) throw new Error(`SHA256SUMS has no line for ${name}`);
    if (expected !== actual) throw new Error(`${name} does not match SHA256SUMS (expected ${expected}, got ${actual})`);
  }
  return { wasm, rpd, wasmSha256, rpdSha256 };
}

/** Publish with no package owner, as the other deploy scripts do. */
export function buildPublishManifest(packageDefinition: string, wasmBlobHash: string): string {
  return `
PUBLISH_PACKAGE_ADVANCED
  Enum<OwnerRole::None>()
  ${packageDefinition}
  Blob("${wasmBlobHash}")
  Map<String, Tuple>()
  None;
`.trim();
}

/**
 * Instantiate the gate. Needs no badge proof: the gate holds no power until
 * the step-4 re-point, and the arguments fix who owns it, which the read-back
 * checks. No lock_fee: the signer (or wallet) adds it.
 */
export function buildInstantiateManifest(packageAddress: string, i: GateInputs): string {
  if (!/^package_(rdx|tdx_2_)1[a-z0-9]+$/.test(packageAddress)) throw new Error("not a package address");
  return `
CALL_FUNCTION
  Address("${packageAddress}")
  "MemeGridMintGate"
  "instantiate"
  Address("${i.collection}")
  Address("${i.ownerBadge}")
  Address("${i.backupBadge}")
  Address("${i.operatorBadge}")
  ${i.dailyCap}u32;
`.trim();
}

export interface Check {
  ok: boolean;
  lines: string[];
}

function checker() {
  const lines: string[] = [];
  let ok = true;
  return {
    fail: (m: string) => { ok = false; lines.push(`✖ ${m}`); },
    pass: (m: string) => { lines.push(`✓ ${m}`); },
    done: (): Check => ({ ok, lines }),
  };
}

// Rule shapes as the Gateway returns them (programmatic JSON). Copied from a
// real read of the live meme-nfts component and collection on 2026-11-29:
//   require(X)                 → { type: "Protected", access_rule: { type: "ProofRule",
//                                  proof_rule: { type: "Require", requirement: { type: "Resource", resource: X } } } }
//   require(X) || require(Y)   → { type: "Protected", access_rule: { type: "AnyOf", access_rules: [ProofRule X, ProofRule Y] } }
//   deny_all                   → { type: "DenyAll" }

function proofRuleResource(node: any): string | null {
  return node?.type === "ProofRule" &&
    node.proof_rule?.type === "Require" &&
    node.proof_rule.requirement?.type === "Resource" &&
    typeof node.proof_rule.requirement.resource === "string"
    ? node.proof_rule.requirement.resource
    : null;
}

/** Exactly `require(resource)`, nothing more. */
export function isExactlyRequire(rule: any, resource: string): boolean {
  return rule?.type === "Protected" && proofRuleResource(rule.access_rule) === resource;
}

/** Exactly `require(a) || require(b)` (either order), nothing more. */
export function isExactlyAnyOfTwo(rule: any, a: string, b: string): boolean {
  if (rule?.type !== "Protected" || rule.access_rule?.type !== "AnyOf") return false;
  const rules = rule.access_rule.access_rules;
  if (!Array.isArray(rules) || rules.length !== 2) return false;
  const got = rules.map(proofRuleResource);
  return got.includes(a) && got.includes(b) && a !== b;
}

const isDenyAll = (rule: any) => rule?.type === "DenyAll";

function roleRule(details: any, module: string, name: string): any {
  const entries: any[] = Array.isArray(details?.role_assignments?.entries) ? details.role_assignments.entries : [];
  const e = entries.find((x) => x?.role_key?.module === module && x?.role_key?.name === name);
  return e?.assignment?.explicit_rule;
}

/**
 * Check a gate from its Gateway /state/entity/details item against what was
 * asked. Strict: a rule with an extra badge, a different blueprint or package,
 * or another collection fails. Meant to be run again, read-only, from the
 * owner's own machine (`--verify`) before step 4 wires the address.
 */
export function checkGateReadBack(item: any, i: GateInputs, expectedPackage: string): Check {
  const c = checker();
  const d = item?.details;

  if (d?.package_address === expectedPackage) c.pass(`package = ${expectedPackage}`);
  else c.fail(`package = ${JSON.stringify(d?.package_address)} (expected ${expectedPackage})`);
  if (d?.blueprint_name === "MemeGridMintGate") c.pass("blueprint = MemeGridMintGate");
  else c.fail(`blueprint = ${JSON.stringify(d?.blueprint_name)} (expected "MemeGridMintGate")`);

  const owner = d?.role_assignments?.owner;
  if (owner?.updater === "Owner") c.pass("owner role updater = Owner (not a fixed rule)");
  else c.fail(`owner role updater = ${JSON.stringify(owner?.updater)} (expected "Owner")`);
  if (isExactlyAnyOfTwo(owner?.rule, i.ownerBadge, i.backupBadge)) c.pass("owner rule is exactly owner badge OR backup badge");
  else c.fail(`owner rule is not exactly owner badge OR backup badge: ${JSON.stringify(owner?.rule ?? null).slice(0, 200)}`);

  if (isExactlyRequire(roleRule(d, "Main", "operator"), i.operatorBadge)) c.pass("operator role is exactly the operator badge");
  else c.fail("operator role is not exactly the operator badge");
  if (isDenyAll(roleRule(d, "Main", "pauser"))) c.pass("pauser role is deny-all");
  else c.fail("pauser role is not deny-all");

  const fields: any[] = Array.isArray(d?.state?.fields) ? d.state.fields : [];
  const field = (n: string) => fields.find((f) => f?.field_name === n);
  const missing = ["collection", "paused", "daily_cap", "day", "minted_today"].filter((n) => !field(n));
  if (missing.length === 0) c.pass("state fields are named (the server's hold check can read them)");
  else c.fail(`state fields not named by the Gateway: ${missing.join(", ")} — the server would hold forever in gate mode`);

  if (field("collection")?.value === i.collection) c.pass(`collection = ${i.collection}`);
  else c.fail(`collection = ${JSON.stringify(field("collection")?.value)} (expected ${i.collection})`);
  if (field("paused")?.value === true) c.pass("gate is paused");
  else c.fail(`paused = ${JSON.stringify(field("paused")?.value)} (expected true)`);
  if (field("daily_cap")?.value === String(i.dailyCap)) c.pass(`daily_cap = ${i.dailyCap}`);
  else c.fail(`daily_cap = ${JSON.stringify(field("daily_cap")?.value)} (expected "${i.dailyCap}")`);

  return c.done();
}

/**
 * Method-to-role auth of the blueprint, as `enable_method_auth!` in
 * scrypto/meme-mint-gate/src/lib.rs declares it. This lives in the package
 * DEFINITION (.rpd), not in the wasm, so pinning the code hash alone would
 * pass a package with the CI wasm and a doctored definition.
 */
export const EXPECTED_METHOD_AUTH: Record<string, "Public" | string[]> = {
  mint: ["operator"],
  pause: ["pauser", "_owner_"],
  unpause: ["_owner_"],
  set_daily_cap: ["_owner_"],
  set_entry: ["_owner_"],
  remove_entry: ["_owner_"],
  status: "Public",
  get_entry: "Public",
};
export const EXPECTED_ROLES = ["operator", "pauser"];

/**
 * Every function of the blueprint and its receiver (null = a function, not a
 * method), from `&self` / `&mut self` in scrypto/meme-mint-gate/src/lib.rs.
 * A test derives this from the source.
 */
export const EXPECTED_RECEIVERS: Record<string, null | "SelfRef" | "SelfRefMut"> = {
  instantiate: null,
  mint: "SelfRefMut",
  pause: "SelfRefMut",
  unpause: "SelfRefMut",
  set_daily_cap: "SelfRefMut",
  set_entry: "SelfRefMut",
  remove_entry: "SelfRefMut",
  status: "SelfRef",
  get_entry: "SelfRef",
};

const sameSet = (a: unknown, b: string[]) =>
  Array.isArray(a) && a.length === b.length && b.every((x) => a.includes(x));

/**
 * The package is the CI build, code AND definition:
 *  - code: the Gateway's code_hash_hex is blake2b-256 of the wasm (checked
 *    2026-11-29 against the live meme-nfts package, whose code_hex hashes to
 *    its code_hash_hex), the same as blobHash;
 *  - definition: exactly one blueprint, MemeGridMintGate, whose locked auth
 *    template is EXPECTED_METHOD_AUTH / EXPECTED_ROLES (each role updatable by
 *    the owner only), functions open (instantiate), and royalties off and
 *    locked;
 *  - routing: every function name runs the wasm export of the same name
 *    (`MemeGridMintGate_<name>`) in this code, with the receiver the source
 *    declares, and nothing else (no hooks, features, transient or outer
 *    blueprint). The engine checks only that a named export exists, not that
 *    it matches the function name, so without this a doctored definition
 *    could route a Public method (e.g. `status`) to the mint export.
 * Shapes as the Gateway returns them for the live meme-nfts package.
 */
export function checkPackage(pkgItem: any, wasmBlobHash: string): Check {
  const c = checker();
  const d = pkgItem?.details;
  const codes: any[] = d?.codes?.items ?? [];
  if (codes.length === 1 && codes[0]?.code_hash_hex === wasmBlobHash) c.pass(`package code hash = CI wasm (${wasmBlobHash.slice(0, 16)}…)`);
  else c.fail(`package code hash ${JSON.stringify(codes.map((x) => x?.code_hash_hex))} ≠ CI wasm ${wasmBlobHash}`);

  const bps: any[] = d?.blueprints?.items ?? [];
  if (bps.length !== 1 || d?.blueprints?.total_count !== 1 || bps[0]?.name !== "MemeGridMintGate") {
    c.fail(`package blueprints = ${JSON.stringify(bps.map((b) => b?.name))} (expected exactly ["MemeGridMintGate"])`);
    return c.done();
  }
  const bp = bps[0];
  const t = bp.auth_template;
  if (t?.method_auth_type === "StaticRoleDefinition" && t?.function_auth_type === "AllowAll" && bp.auth_template_is_locked === true) {
    c.pass("auth template: static role definition, locked; functions open");
  } else {
    c.fail(`auth template: method_auth_type ${JSON.stringify(t?.method_auth_type)}, function_auth_type ${JSON.stringify(t?.function_auth_type)}, locked ${JSON.stringify(bp.auth_template_is_locked)}`);
  }

  const roles = t?.method_roles?.roles ?? {};
  const roleNames = Object.keys(roles);
  if (sameSet(roleNames, EXPECTED_ROLES) && EXPECTED_ROLES.every((r) => sameSet(roles[r]?.updater_roles, ["_owner_"]))) {
    c.pass("roles: operator and pauser, each updatable by the owner only");
  } else {
    c.fail(`roles: ${JSON.stringify(roles)} (expected operator and pauser, updater [_owner_])`);
  }

  const map = t?.method_roles?.method_accessibility_map ?? {};
  const wrong: string[] = [];
  const methods = Object.keys(EXPECTED_METHOD_AUTH);
  for (const m of new Set([...methods, ...Object.keys(map)])) {
    const want = EXPECTED_METHOD_AUTH[m];
    const got = map[m];
    const ok = want === undefined ? false
      : want === "Public" ? got?.type === "Public"
      : got?.type === "RoleProtected" && sameSet(got.allowed_roles, want);
    if (!ok) wrong.push(`${m}: ${JSON.stringify(got ?? null)} (expected ${JSON.stringify(want ?? "absent")})`);
  }
  if (wrong.length === 0) c.pass("method auth matches the blueprint (mint = operator only; admin = owner)");
  else c.fail(`method auth differs: ${wrong.join("; ")}`);

  if (bp.royalty_config?.is_enabled === false && bp.royalty_config_is_locked === true) c.pass("royalties off and locked");
  else c.fail(`royalties: ${JSON.stringify(bp.royalty_config)} locked ${JSON.stringify(bp.royalty_config_is_locked)}`);

  const def = bp.definition;
  const fnNames = Object.keys(EXPECTED_RECEIVERS);
  const exportsMap = def?.function_exports ?? {};
  const fns = def?.interface?.functions ?? {};
  const routing: string[] = [];
  if (!sameSet(Object.keys(exportsMap), fnNames)) routing.push(`function_exports = ${JSON.stringify(Object.keys(exportsMap))}`);
  if (!sameSet(Object.keys(fns), fnNames)) routing.push(`interface functions = ${JSON.stringify(Object.keys(fns))}`);
  for (const name of fnNames) {
    const ex = exportsMap[name];
    if (ex?.export_name !== `MemeGridMintGate_${name}` || ex?.code_hash !== wasmBlobHash) routing.push(`${name} → ${JSON.stringify(ex ?? null)}`);
    const want = EXPECTED_RECEIVERS[name];
    const ri = fns[name]?.receiver_info;
    const okRecv = want === null
      ? ri === null
      : ri?.receiver === want && ri?.reference_type?.normal === true && ri?.reference_type?.direct_access === false;
    if (!okRecv) routing.push(`${name} receiver ${JSON.stringify(ri ?? null)} (expected ${JSON.stringify(want)})`);
  }
  const iface = def?.interface;
  if (!Array.isArray(def?.hook_exports) || def.hook_exports.length !== 0) routing.push(`hook_exports = ${JSON.stringify(def?.hook_exports ?? null)}`);
  if (!Array.isArray(iface?.features) || iface.features.length !== 0) routing.push(`features = ${JSON.stringify(iface?.features ?? null)}`);
  if (iface?.is_transient !== false) routing.push(`is_transient = ${JSON.stringify(iface?.is_transient)}`);
  if (iface?.outer_blueprint !== null) routing.push(`outer_blueprint = ${JSON.stringify(iface?.outer_blueprint)}`);
  if (routing.length === 0) c.pass("every function runs its own export in this code, with the declared receiver; no hooks or features");
  else c.fail(`function routing differs: ${routing.join("; ").slice(0, 600)}`);

  return c.done();
}

/**
 * The operator badge as the step-3 recipe makes it: a fungible resource with
 * supply 1, withdrawing denied and locked, recall by exactly the owner badge
 * and locked. A plain movable badge fails.
 */
export function checkOperatorBadge(item: any, ownerBadge: string): Check {
  const c = checker();
  const d = item?.details;
  if (d?.type === "FungibleResource" && d?.total_supply === "1") c.pass("operator badge: fungible, supply 1");
  else c.fail(`operator badge: type ${JSON.stringify(d?.type)}, supply ${JSON.stringify(d?.total_supply)} (expected FungibleResource, "1")`);
  if (isDenyAll(roleRule(d, "Main", "withdrawer")) && isDenyAll(roleRule(d, "Main", "withdrawer_updater"))) c.pass("operator badge: cannot be withdrawn (locked)");
  else c.fail("operator badge: withdrawer / withdrawer_updater are not both deny-all");
  if (isExactlyRequire(roleRule(d, "Main", "recaller"), ownerBadge) && isDenyAll(roleRule(d, "Main", "recaller_updater"))) c.pass("operator badge: owner badge can recall it (locked)");
  else c.fail("operator badge: recaller is not exactly the owner badge, or recaller_updater is not deny-all");
  return c.done();
}

/**
 * The gate's owner badge is the collection's owner: the collection's
 * minter_updater rule is exactly that badge. This is the state before step 6;
 * after step 6 re-points the updaters to owner OR backup, this check refuses
 * and must be revisited before re-running the tooling (e.g. for a new gate). On mainnet a different badge here
 * would put a permanently locked recaller (the operator badge) and the gate's
 * owner rule on the wrong key.
 */
export function checkCollectionOwnerBadge(collectionItem: any, ownerBadge: string): Check {
  const c = checker();
  if (isExactlyRequire(roleRule(collectionItem?.details, "Main", "minter_updater"), ownerBadge)) {
    c.pass("owner badge is the collection's minter_updater badge");
  } else {
    c.fail("owner badge is NOT the collection's minter_updater badge");
  }
  return c.done();
}

/**
 * Owner and backup badges: supply 1 or 2, and no more can ever be minted
 * (minter and minter_updater deny-all; true of the live owner badge, Gateway
 * read 2026-11-29, and of the backup badge --badges creates).
 */
export function checkOwnerSideBadge(item: any, label: string): Check {
  const c = checker();
  const d = item?.details;
  const s = d?.total_supply;
  if (s === "1" || s === "2") c.pass(`${label}: supply ${s}`);
  else c.fail(`${label}: supply ${JSON.stringify(s)} (expected 1 or 2)`);
  if (isDenyAll(roleRule(d, "Main", "minter")) && isDenyAll(roleRule(d, "Main", "minter_updater"))) c.pass(`${label}: supply cannot grow (minting locked off)`);
  else c.fail(`${label}: minter / minter_updater are not both deny-all, so more could be minted`);
  return c.done();
}

// ── Badge creation (wallet manifests the owner signs before step 3) ─────────

/** AccessRule `require(resource)`, written numerically so older toolkits parse it too. */
function requireResource(resource: string): string {
  // AccessRule::Protected(CompositeRequirement::BasicRequirement(BasicRequirement::Require(ResourceOrNonFungible::Resource(..))))
  return `Enum<2u8>(Enum<0u8>(Enum<0u8>(Enum<1u8>(Address("${resource}")))))`;
}

function badgeManifest(name: string, description: string, recallRoles: string, withdrawRoles: string, depositTo: string): string {
  return `
CREATE_FUNGIBLE_RESOURCE_WITH_INITIAL_SUPPLY
  Enum<OwnerRole::None>()
  true
  0u8
  Decimal("1")
  Tuple(
    None,
    None,
    None,
    ${recallRoles},
    ${withdrawRoles},
    None
  )
  Tuple(
    Map<String, Tuple>(
      "name" => Tuple(Some(Enum<Metadata::String>("${name}")), true),
      "description" => Tuple(Some(Enum<Metadata::String>("${description}")), true)
    ),
    Map<String, Enum>()
  )
  None;

CALL_METHOD
  Address("${depositTo}")
  "try_deposit_batch_or_abort"
  Expression("ENTIRE_WORKTOP")
  None;
`.trim();
}

/**
 * The server's operator badge, as the ledger test
 * `hardened_operator_badge_mints_cannot_move_and_owner_can_recall` creates it:
 * supply 1, no mint or burn, withdrawing denied (a stolen server key cannot
 * move it), recall by the owner badge, both rules locked. Deposited into the
 * server's signing account.
 */
export function buildOperatorBadgeManifest(ownerBadge: string, serverAccount: string, isMainnet: boolean): string {
  const net = isMainnet ? "rdx" : "tdx_2_";
  if (!new RegExp(`^resource_${net}1[a-z0-9]+$`).test(ownerBadge)) throw new Error("owner badge is not a resource address on this network");
  if (!new RegExp(`^account_${net}1[a-z0-9]+$`).test(serverAccount)) throw new Error("server account is not an account address on this network");
  return badgeManifest(
    "MEME GRID Mint Gate Operator",
    "Mint-only badge for the MEME GRID mint gate. Cannot be withdrawn; the owner badge can recall it.",
    `Some(Tuple(Some(${requireResource(ownerBadge)}), Some(Enum<AccessRule::DenyAll>())))`,
    `Some(Tuple(Some(Enum<AccessRule::DenyAll>()), Some(Enum<AccessRule::DenyAll>())))`,
    serverAccount,
  );
}

/**
 * The gate's backup owner badge: supply 1, no mint or burn, can be moved
 * (so it can go to an Access Controller or new custody later), not
 * recallable. Deposited into the backup account the owner names.
 */
export function buildBackupBadgeManifest(backupAccount: string, isMainnet: boolean): string {
  const net = isMainnet ? "rdx" : "tdx_2_";
  if (!new RegExp(`^account_${net}1[a-z0-9]+$`).test(backupAccount)) throw new Error("backup account is not an account address on this network");
  return badgeManifest(
    "MEME GRID Mint Gate Backup Owner",
    "Backup owner badge for the MEME GRID mint gate. Keep under key material separate from the owner badge.",
    "None",
    "None",
    backupAccount,
  );
}
