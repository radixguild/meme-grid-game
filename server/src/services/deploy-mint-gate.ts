#!/usr/bin/env npx tsx
/**
 * Step 3 of docs/MINT-GATE.md: publish the mint-gate package and instantiate
 * the gate. DRY RUN BY DEFAULT. Only --apply signs.
 *
 * Modes (the owner runs --badges and --apply; agents run the read-only ones):
 *
 *   --badges
 *       On the server box. Proves BOT_PRIVATE_KEY controls the configured
 *       account (assertSignerCustody) and that GATE_OWNER_BADGE exists and (on
 *       mainnet) is the collection's minter_updater badge, then prints and previews the two
 *       badge-creation manifests for the owner's wallet: the operator badge
 *       (to that proven account) and the backup owner badge (to
 *       GATE_BACKUP_ACCOUNT). Needs GATE_OWNER_BADGE, GATE_BACKUP_ACCOUNT.
 *       Signs nothing.
 *
 *   --artifacts <dir> [--expect-wasm-sha256 <hex>]
 *       Dry run. <dir> = the `scrypto-build-<sha>` artifact of a merged main
 *       commit. Checks the GATE_* inputs, the artifacts against SHA256SUMS
 *       (and, if given, the wasm against the SHA-256 printed in that CI run's
 *       log: SHA256SUMS sits next to the files it describes, so on its own it
 *       catches corruption, not substitution), the badges on the Gateway
 *       (the operator badge must be the hardened recipe), previews the
 *       publish, and prints the instantiate manifest. Signs nothing.
 *
 *   --artifacts <dir> --apply [--package <package>]
 *       Proves custody, repeats the dry run, publishes (server key), previews
 *       and submits the instantiate, then runs the strict read-back. Writes
 *       deploy-state.json "mintGate". With --package it skips the publish and
 *       resumes from that package, after checking its code and definition
 *       (for a publish that committed and an instantiate that did not).
 *
 *   --verify <component> --package <package> --artifacts <dir>
 *       Read-only, needs no key. Run it on the OWNER's own machine against
 *       the address about to be wired at step 4: the box that deployed the
 *       gate is the one whose key the gate exists to distrust. Checks the
 *       component's package and blueprint, the exact owner/operator/pauser
 *       rules, the collection, paused and the cap, and that the package's
 *       code is the CI wasm and its definition (method auth, roles,
 *       royalties) is the blueprint's.
 *
 * Env: GATE_COLLECTION, GATE_OWNER_BADGE, GATE_BACKUP_BADGE,
 * GATE_OPERATOR_BADGE, GATE_DAILY_CAP (0..1000, at least the server's
 * NFT_MINT_DAILY_CAP); plus BOT_PRIVATE_KEY / RADIX_*_ADDRESS for --badges and
 * --apply.
 *
 * Why the server key may sign publish and instantiate: neither needs or
 * grants a badge, and the gate has no power until the owner badge re-points
 * the collection's minter rule (step 4). A gate that fails --verify must not
 * be wired; step 4's runbook requires that check from the owner's machine.
 */

import path from "path";
import fs from "fs";
import dotenv from "dotenv";

// This project's own secrets only (see config/load-env.ts).
for (const f of [path.join(__dirname, "../../secrets.env"), path.join(__dirname, "../../.env")]) {
  if (fs.existsSync(f)) dotenv.config({ path: f, override: false });
}

import {
  signAndSubmit, signAndSubmitWithBlobs, waitForCommit, getCommittedDetails,
  saveDeployState, blobHash, rpdToManifestValue, getCurrentEpoch, assertSignerCustody,
  NETWORK_NAME, IS_MAINNET, ACCOUNT, DASHBOARD_URL, GATEWAY_URL,
} from "./signer";
import {
  readGateInputs, loadGateArtifacts, buildPublishManifest, buildInstantiateManifest,
  checkGateReadBack, checkPackage, checkOperatorBadge, checkOwnerSideBadge, Check,
  checkCollectionOwnerBadge, LIVE_COLLECTION,
  GateInputs, GateArtifacts, buildOperatorBadgeManifest, buildBackupBadgeManifest,
} from "./mint-gate-deploy";

const APPLY = process.argv.includes("--apply");

function argValue(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function gateway(pathname: string, body: unknown): Promise<any> {
  const res = await fetch(`${GATEWAY_URL}${pathname}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Gateway ${pathname} ${res.status}: ${JSON.stringify(data).slice(0, 300)}`);
  return data;
}

async function details(addresses: string[]): Promise<Map<string, any>> {
  const data = await gateway("/state/entity/details", { addresses });
  return new Map((data.items ?? []).map((it: any) => [it.address, it]));
}

/** /transaction/preview with free credit and no signatures (nothing here needs one). */
async function preview(manifest: string, blobs: Buffer[] = []): Promise<{ ok: boolean; detail: string }> {
  const epoch = await getCurrentEpoch();
  const data = await gateway("/transaction/preview", {
    manifest,
    blobs_hex: blobs.map((b) => b.toString("hex")),
    start_epoch_inclusive: epoch,
    end_epoch_exclusive: epoch + 10,
    tip_percentage: 0,
    nonce: Math.floor(Math.random() * 0xffffffff),
    signer_public_keys: [],
    flags: { use_free_credit: true, assume_all_signature_proofs: false, skip_epoch_check: false },
  });
  const status = data?.receipt?.status;
  return { ok: status === "Succeeded", detail: status === "Succeeded" ? "Succeeded" : `${status}: ${data?.receipt?.error_message ?? "?"}` };
}

function report(title: string, c: Check): boolean {
  console.log(`  ${title}`);
  for (const l of c.lines) console.log(`    ${l}`);
  return c.ok;
}

/** BOT_PRIVATE_KEY must control the configured account (exits otherwise). */
async function requireCustody(): Promise<void> {
  if (!process.env.BOT_PRIVATE_KEY || !ACCOUNT) {
    throw new Error("BOT_PRIVATE_KEY and the network's RADIX_*_ADDRESS must both be set");
  }
  await assertSignerCustody();
}

function loadArtifactsChecked(dir: string): GateArtifacts {
  const art = loadGateArtifacts(dir);
  console.log(`  ✓ artifacts match their SHA256SUMS  wasm sha256 ${art.wasmSha256}`);
  const expect = argValue("--expect-wasm-sha256");
  if (expect) {
    if (expect.toLowerCase() !== art.wasmSha256) throw new Error(`wasm sha256 ${art.wasmSha256} ≠ --expect-wasm-sha256 ${expect}`);
    console.log("  ✓ wasm sha256 matches the value from the CI run log");
  } else {
    console.log("  ! SHA256SUMS came with the files. Compare the wasm sha256 above with the scrypto-build run log for the commit, or pass --expect-wasm-sha256.");
  }
  return art;
}

async function checkBadges(i: GateInputs): Promise<void> {
  const addresses = [i.collection, i.ownerBadge, i.backupBadge, i.operatorBadge];
  const found = await details(addresses);
  const missing = addresses.filter((a) => !found.has(a));
  if (missing.length) throw new Error(`not found on the Gateway: ${missing.join(", ")}`);
  console.log("  ✓ collection and all three badges exist on the Gateway");
  const ok = [
    report("owner badge", checkOwnerSideBadge(found.get(i.ownerBadge), "owner badge")),
    report("backup badge", checkOwnerSideBadge(found.get(i.backupBadge), "backup badge")),
    report("operator badge", checkOperatorBadge(found.get(i.operatorBadge), i.ownerBadge)),
    report("collection", checkCollectionOwnerBadge(found.get(i.collection), i.ownerBadge)),
  ].every(Boolean);
  if (!ok) throw new Error("badge checks failed (see above)");
}

function warnCaps(i: GateInputs): void {
  const raw = (process.env.NFT_MINT_DAILY_CAP ?? "").trim();
  if (/^\d+$/.test(raw) && Number(raw) > i.dailyCap) {
    console.log(`  ! GATE_DAILY_CAP ${i.dailyCap} is below the server's NFT_MINT_DAILY_CAP ${raw}: the gate would refuse mints the server starts.`);
  }
}

function printInputs(i: GateInputs): void {
  console.log(`  collection     ${i.collection}`);
  console.log(`  owner badge    ${i.ownerBadge}`);
  console.log(`  backup badge   ${i.backupBadge}`);
  console.log(`  operator badge ${i.operatorBadge}`);
  console.log(`  daily cap      ${i.dailyCap}\n`);
}

/** --badges: print and preview the badge-creation manifests. Never signs. */
async function badges(): Promise<void> {
  await requireCustody();
  const ownerBadge = (process.env.GATE_OWNER_BADGE ?? "").trim();
  const backupAccount = (process.env.GATE_BACKUP_ACCOUNT ?? "").trim();

  // The operator badge's recaller is locked to GATE_OWNER_BADGE for good, so
  // check it before printing anything to sign: it must exist and, on mainnet,
  // be the collection's owner (its minter_updater badge).
  const collection = IS_MAINNET ? LIVE_COLLECTION : (process.env.GATE_COLLECTION ?? "").trim();
  const found = await details([ownerBadge, ...(collection ? [collection] : [])].filter(Boolean));
  if (!found.has(ownerBadge)) throw new Error(`GATE_OWNER_BADGE ${ownerBadge || "(unset)"} not found on the Gateway`);
  if (collection) {
    if (!report("owner badge", checkCollectionOwnerBadge(found.get(collection), ownerBadge))) {
      throw new Error("GATE_OWNER_BADGE is not the collection's owner badge; refusing to print a manifest that locks it in as recaller");
    }
  } else {
    console.log("  ! GATE_COLLECTION unset (off mainnet): the owner badge was not checked against a collection");
  }
  // A backup account need not exist on the ledger yet (an unused account is
  // virtual until first use), so only its network and format are checked.
  const manifests: Array<[string, string]> = [
    [`Operator badge → server account ${ACCOUNT} (custody proven above)`, buildOperatorBadgeManifest(ownerBadge, ACCOUNT, IS_MAINNET)],
    [`Backup owner badge → ${backupAccount}`, buildBackupBadgeManifest(backupAccount, IS_MAINNET)],
  ];
  for (const [title, m] of manifests) {
    const p = await preview(m);
    console.log(`\n  ── ${title} — preview ${p.ok ? "✓" : "✖"} ${p.detail}\n`);
    console.log(m);
  }
  console.log("\n  Sign each in the wallet (it adds the fee). Register both badges before step 3.\n");
}

/** --verify: strict read-only check of a deployed gate. Needs no key. */
async function verify(component: string): Promise<void> {
  const pkg = argValue("--package");
  if (!pkg) throw new Error("--verify needs --package <package address> (from your own record of the publish)");
  const inputs = readGateInputs(process.env, IS_MAINNET);
  printInputs(inputs);
  const found = await details([component, pkg]);
  let ok = report(`gate ${component}`, checkGateReadBack(found.get(component), inputs, pkg));
  const dir = argValue("--artifacts");
  if (!dir) throw new Error("--verify needs --artifacts <dir>: without the CI build the package cannot be checked");
  ok = report(`package ${pkg}`, checkPackage(found.get(pkg), blobHash(loadArtifactsChecked(dir).wasm))) && ok;
  if (!ok) {
    console.error("\n  ✖ Verify failed. Do NOT wire this gate (step 4).\n");
    process.exit(1);
  }
  console.log("\n  ✓ Verify passed.\n");
}

async function main() {
  if (process.argv.includes("--badges")) return badges();
  const verifyTarget = argValue("--verify");
  if (verifyTarget) return verify(verifyTarget);

  console.log(`\n  Mint gate — step 3 (${NETWORK_NAME}) — ${APPLY ? "APPLY" : "dry run"}\n`);
  if (APPLY) await requireCustody();

  const inputs = readGateInputs(process.env, IS_MAINNET);
  printInputs(inputs);
  warnCaps(inputs);

  const dir = argValue("--artifacts");
  if (!dir) throw new Error("--artifacts <dir> is required (the scrypto-build-<sha> CI artifact)");
  const art = loadArtifactsChecked(dir);

  await checkBadges(inputs);

  const wasmBlobHash = blobHash(art.wasm);
  const publish = buildPublishManifest(await rpdToManifestValue(art.rpd), wasmBlobHash);
  const pre = await preview(publish, [art.wasm]);
  console.log(`  ${pre.ok ? "✓" : "✖"} publish preview: ${pre.detail}`);
  if (!pre.ok) process.exit(1);

  if (!APPLY) {
    console.log("\n  Instantiate manifest (after publish; replace <PACKAGE>; for a wallet, as is — no lock_fee):\n");
    console.log(buildInstantiateManifest("package_rdx1placeholder", inputs).replace("package_rdx1placeholder", "<PACKAGE>"));
    console.log("\n  Dry run only. Nothing signed. Re-run with --apply to publish and instantiate.\n");
    return;
  }

  // --package <addr>: resume after a publish that committed but an instantiate
  // that did not. The package must already hold exactly the CI wasm.
  const resumePackage = argValue("--package");
  let packageAddress: string;
  let publishHash: string | null = null;
  if (resumePackage) {
    const f = await details([resumePackage]);
    if (!report(`resuming with package ${resumePackage}`, checkPackage(f.get(resumePackage), wasmBlobHash))) process.exit(1);
    packageAddress = resumePackage;
  } else {
    publishHash = await signAndSubmitWithBlobs(publish, [art.wasm], "deploy");
    const published = await waitForCommit(publishHash);
    if (!published.success) throw new Error(`publish failed: ${JSON.stringify(published.status).slice(0, 300)}`);
    const pubEntities: string[] = (await getCommittedDetails(publishHash)).transaction?.affected_global_entities ?? [];
    const found = pubEntities.find((e) => e.startsWith(IS_MAINNET ? "package_rdx1" : "package_tdx_2_1"));
    if (!found) throw new Error(`no package address in ${publishHash}`);
    packageAddress = found;
    console.log(`  ✓ package ${packageAddress}  ${DASHBOARD_URL}/transaction/${publishHash}`);
    saveDeployState({ mintGate: { packageAddress, publishTx: publishHash, wasmSha256: art.wasmSha256, rpdSha256: art.rpdSha256 } });
  }

  const instantiate = buildInstantiateManifest(packageAddress, inputs);
  const pre2 = await preview(instantiate);
  console.log(`  ${pre2.ok ? "✓" : "✖"} instantiate preview: ${pre2.detail}`);
  if (!pre2.ok) process.exit(1);

  const instHash = await signAndSubmit(instantiate, "deploy");
  const inst = await waitForCommit(instHash);
  if (!inst.success) throw new Error(`instantiate failed: ${JSON.stringify(inst.status).slice(0, 300)}`);
  const instEntities: string[] = (await getCommittedDetails(instHash)).transaction?.affected_global_entities ?? [];
  const component = instEntities.find((e) => e.startsWith(IS_MAINNET ? "component_rdx1" : "component_tdx_2_1"));
  if (!component) throw new Error(`no component address in ${instHash}`);
  console.log(`  ✓ gate ${component}  ${DASHBOARD_URL}/transaction/${instHash}`);

  const found = await details([component, packageAddress]);
  const ok = [
    report("read-back", checkGateReadBack(found.get(component), inputs, packageAddress)),
    report("package code", checkPackage(found.get(packageAddress), wasmBlobHash)),
  ].every(Boolean);

  saveDeployState({
    mintGate: {
      packageAddress, publishTx: publishHash, wasmSha256: art.wasmSha256, rpdSha256: art.rpdSha256,
      component, instantiateTx: instHash, ...inputs, readBackOk: ok,
    },
  });
  if (!ok) {
    console.error("\n  ✖ Read-back failed. Do NOT wire this gate (step 4). See docs/MINT-GATE.md.\n");
    process.exit(1);
  }
  console.log("\n  Step 3 done. The gate is paused with an empty allowlist and cannot mint yet.");
  console.log(`  Before step 4, run --verify ${component} --package ${packageAddress} on your own machine.\n`);
}

main().catch((err) => {
  console.error(`\n  ✖ ${err.message}\n`);
  process.exit(1);
});
