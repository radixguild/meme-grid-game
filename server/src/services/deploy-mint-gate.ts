#!/usr/bin/env npx tsx
/**
 * Step 3 of docs/MINT-GATE.md: publish the mint-gate package and instantiate
 * the gate. DRY RUN BY DEFAULT.
 *
 * Usage (the owner runs this; agents run the dry runs only):
 *   RADIX_NETWORK=mainnet npx tsx src/services/deploy-mint-gate.ts --badges
 *       prints and previews the two badge-creation manifests for a wallet
 *       (needs GATE_OWNER_BADGE, GATE_BACKUP_ACCOUNT; the operator badge goes
 *       to this server's signing account). Signs nothing.
 *   RADIX_NETWORK=mainnet npx tsx src/services/deploy-mint-gate.ts --artifacts <dir>
 *   RADIX_NETWORK=mainnet npx tsx src/services/deploy-mint-gate.ts --artifacts <dir> --apply
 *
 *   <dir> = the `scrypto-build-<sha>` artifact of a merged main commit
 *           (scrypto-build.yml): meme_mint_gate.wasm, meme_mint_gate.rpd, SHA256SUMS.
 *
 * Env (all required, no defaults):
 *   GATE_COLLECTION      the collection to mint into (mainnet: must be the live one)
 *   GATE_OWNER_BADGE     owner badge (proposed: the collection's owner badge)
 *   GATE_BACKUP_BADGE    backup owner badge, under separate key material
 *   GATE_OPERATOR_BADGE  the server's operator badge (mint only)
 *   GATE_DAILY_CAP       0..1000, ≥ the server's NFT_MINT_DAILY_CAP
 *   plus the signer's BOT_PRIVATE_KEY / RADIX_*_ADDRESS (fees only).
 *
 * Dry run: checks the inputs and artifacts, checks every address exists on the
 * Gateway, previews the publish (/transaction/preview, nothing signed), and
 * prints the instantiate manifest for a wallet.
 *
 * --apply: publishes (signed by the server key), previews then submits the
 * instantiate, reads the gate back and checks it (owner rule updatable and
 * naming both badges, operator role, state fields named, paused, cap). Writes
 * deploy-state.json "mintGate".
 *
 * Why the server key may sign this: neither transaction needs a badge or
 * grants one. The gate has no power until the owner badge re-points the
 * collection's minter rule (step 4), and the read-back shows who owns it
 * before that. A gate instantiated with the wrong badges fails the read-back
 * and is simply never wired. The owner may instead sign the instantiate in a
 * wallet with the printed manifest.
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
  saveDeployState, blobHash, rpdToManifestValue, getCurrentEpoch,
  NETWORK_NAME, IS_MAINNET, ACCOUNT, DASHBOARD_URL, GATEWAY_URL,
} from "./signer";
import {
  readGateInputs, loadGateArtifacts, buildPublishManifest, buildInstantiateManifest,
  checkGateReadBack, GateInputs, buildOperatorBadgeManifest, buildBackupBadgeManifest,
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

/** /transaction/preview with free credit and no signatures (neither step needs one). */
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

async function checkAddressesExist(i: GateInputs): Promise<void> {
  const addresses = [i.collection, i.ownerBadge, i.backupBadge, i.operatorBadge];
  const data = await gateway("/state/entity/details", { addresses });
  const found = new Set((data.items ?? []).map((it: any) => it.address));
  const missing = addresses.filter((a) => !found.has(a));
  if (missing.length) throw new Error(`not found on the Gateway: ${missing.join(", ")}`);
  console.log("  ✓ collection and all three badges exist on the Gateway");
}

/** --badges: print and preview the badge-creation manifests. Never signs. */
async function badges() {
  const ownerBadge = (process.env.GATE_OWNER_BADGE ?? "").trim();
  const backupAccount = (process.env.GATE_BACKUP_ACCOUNT ?? "").trim();
  if (!ACCOUNT) throw new Error("no signer account configured (the operator badge goes there)");
  const manifests: Array<[string, string]> = [
    ["Operator badge (to the server account " + ACCOUNT + ")", buildOperatorBadgeManifest(ownerBadge, ACCOUNT)],
    ["Backup owner badge (to " + backupAccount + ")", buildBackupBadgeManifest(backupAccount)],
  ];
  for (const [title, m] of manifests) {
    const p = await preview(m);
    console.log(`\n  ── ${title} — preview ${p.ok ? "✓" : "✖"} ${p.detail}\n`);
    console.log(m);
  }
  console.log("\n  Sign each in the wallet (it adds the fee). Register both badges before step 3.\n");
}

async function main() {
  if (process.argv.includes("--badges")) return badges();
  console.log(`\n  Mint gate — step 3 (${NETWORK_NAME}) — ${APPLY ? "APPLY" : "dry run"}\n`);

  const inputs = readGateInputs(process.env, IS_MAINNET);
  console.log(`  collection     ${inputs.collection}`);
  console.log(`  owner badge    ${inputs.ownerBadge}`);
  console.log(`  backup badge   ${inputs.backupBadge}`);
  console.log(`  operator badge ${inputs.operatorBadge}`);
  console.log(`  daily cap      ${inputs.dailyCap}\n`);

  const dir = argValue("--artifacts");
  if (!dir) throw new Error("--artifacts <dir> is required (the scrypto-build-<sha> CI artifact)");
  const art = loadGateArtifacts(dir);
  console.log(`  ✓ artifacts match SHA256SUMS  wasm ${art.wasmSha256.slice(0, 16)}…  rpd ${art.rpdSha256.slice(0, 16)}…`);

  await checkAddressesExist(inputs);

  const publish = buildPublishManifest(await rpdToManifestValue(art.rpd), blobHash(art.wasm));
  const pre = await preview(publish, [art.wasm]);
  console.log(`  ${pre.ok ? "✓" : "✖"} publish preview: ${pre.detail}`);
  if (!pre.ok) process.exit(1);

  if (!APPLY) {
    console.log("\n  Instantiate manifest (after publish; replace <PACKAGE>; for a wallet, as is — no lock_fee):\n");
    console.log(buildInstantiateManifest("package_rdx1placeholder", inputs).replace("package_rdx1placeholder", "<PACKAGE>"));
    console.log("\n  Dry run only. Nothing signed. Re-run with --apply to publish and instantiate.\n");
    return;
  }

  if (!ACCOUNT) throw new Error("no signer account configured");

  const publishHash = await signAndSubmitWithBlobs(publish, [art.wasm], "deploy");
  const published = await waitForCommit(publishHash);
  if (!published.success) throw new Error(`publish failed: ${JSON.stringify(published.status).slice(0, 300)}`);
  const pubEntities: string[] = (await getCommittedDetails(publishHash)).transaction?.affected_global_entities ?? [];
  const packageAddress = pubEntities.find((e) => e.startsWith(IS_MAINNET ? "package_rdx1" : "package_tdx_2_1"));
  if (!packageAddress) throw new Error(`no package address in ${publishHash}`);
  console.log(`  ✓ package ${packageAddress}  ${DASHBOARD_URL}/transaction/${publishHash}`);
  saveDeployState({ mintGate: { packageAddress, publishTx: publishHash, wasmSha256: art.wasmSha256, rpdSha256: art.rpdSha256 } });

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

  const details = await gateway("/state/entity/details", { addresses: [component] });
  const check = checkGateReadBack(details.items?.[0], inputs);
  for (const l of check.lines) console.log(`    ${l}`);

  saveDeployState({
    mintGate: {
      packageAddress, publishTx: publishHash, wasmSha256: art.wasmSha256, rpdSha256: art.rpdSha256,
      component, instantiateTx: instHash, ...inputs, readBackOk: check.ok,
    },
  });
  if (!check.ok) {
    console.error("\n  ✖ Read-back failed. Do NOT wire this gate (step 4). See docs/MINT-GATE.md.\n");
    process.exit(1);
  }
  console.log("\n  Step 3 done. The gate is paused with an empty allowlist and cannot mint yet.");
  console.log("  Next: step 4 (allowlist, re-point, unpause, server env). See docs/MINT-GATE.md.\n");
}

main().catch((err) => {
  console.error(`\n  ✖ ${err.message}\n`);
  process.exit(1);
});
