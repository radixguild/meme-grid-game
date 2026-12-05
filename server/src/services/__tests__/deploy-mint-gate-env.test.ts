/**
 * deploy-mint-gate.ts must load server/secrets.env and server/.env BEFORE
 * signer.ts is evaluated: signer.ts fixes the network, the Gateway URL and the
 * signing account from process.env at import time.
 *
 * The bug this pins (seen on the server box, 3 Dec 2026): the tool called
 * dotenv in its module body, below its imports. Imports are hoisted, so
 * signer.ts ran first, with an empty env. With the env only in the files (the
 * normal case on the box) the tool saw no account and took the network for
 * Stokenet, and `--badges` stopped with "BOT_PRIVATE_KEY and the network's
 * RADIX_*_ADDRESS must both be set".
 *
 * Each case runs the real tool in its own process (signer.ts is evaluated once
 * per process), through fixtures/run-deploy-mint-gate.ts, which points the
 * tool's two fixed env files at fake ones in a temp dir and stubs fetch. The
 * key is a fixed fake ("aa" × 32); the account is the one it derives to.
 * Nothing is signed or sent.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PrivateKey, RadixEngineToolkit, NetworkId } from "@radixdlt/radix-engine-toolkit";

const FIXTURE = path.join(__dirname, "fixtures/run-deploy-mint-gate.ts");
const FAKE_KEY_HEX = "aa".repeat(32);
// Shaped like resource addresses; the stubbed Gateway knows no resource at all.
const SHELL_BADGE = "resource_rdx1shellvalue";
const FILE_BADGE = "resource_rdx1filevalue";

// Every name the tool or signer.ts reads: none may leak in from the shell that
// started the tests, or a case would pass without the files.
const SCRUBBED = /^(RADIX_|BOT_|GATE_|NFT_|DOTENV_)/;

let dir = "";
let account = "";

function runTool(args: string[], shellEnv: Record<string, string> = {}) {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!SCRUBBED.test(k) && k !== "NODE_ENV") env[k] = v;
  }
  // Same loader as this process (tsx), minus any runner flags.
  const execArgv = process.execArgv.filter((a) => !a.startsWith("--test"));
  const out = spawnSync(process.execPath, [...execArgv, FIXTURE, ...args], {
    env: { ...env, DEPLOY_ENV_TEST_DIR: dir, ...shellEnv },
    encoding: "utf8",
    timeout: 60_000,
  });
  if (out.error) throw out.error;
  return { status: out.status, text: `${out.stdout}\n${out.stderr}` };
}

describe("deploy-mint-gate.ts env loading (real tool, one process per case)", () => {
  before(async () => {
    account = await RadixEngineToolkit.Derive.virtualAccountAddressFromPublicKey(
      new PrivateKey.Ed25519(FAKE_KEY_HEX).publicKey(),
      NetworkId.Mainnet,
    );
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "deploy-mint-gate-env-test-"));
    fs.writeFileSync(
      path.join(dir, "planted-secrets.txt"),
      `BOT_PRIVATE_KEY=${FAKE_KEY_HEX}\nBOT_KEY_TYPE=ed25519\n`,
      { mode: 0o600 },
    );
    fs.writeFileSync(
      path.join(dir, "planted-env.txt"),
      `RADIX_NETWORK=mainnet\nRADIX_MAINNET_ADDRESS=${account}\nGATE_OWNER_BADGE=${FILE_BADGE}\n`,
    );
  });

  after(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("with the env only in the files, the signer reads as mainnet with the configured account", () => {
    const r = runTool(["--badges"]);

    assert.doesNotMatch(r.text, /must both be set/, `the signer saw no key or no account:\n${r.text}`);
    // Custody passes only if signer.ts saw the file's network, account and key.
    assert.ok(r.text.includes(`custody verified — signing as ${account}`), `no custody line for ${account}:\n${r.text}`);
    // The first Gateway read goes to mainnet, not to the Stokenet default.
    assert.match(r.text, /FETCH https:\/\/mainnet\.radixdlt\.com\/state\/entity\/details/);
    assert.doesNotMatch(r.text, /stokenet/i);
    // It then stops at the stubbed Gateway (which knows no badge), having signed nothing.
    assert.ok(r.text.includes(`GATE_OWNER_BADGE ${FILE_BADGE} not found on the Gateway`), r.text);
    assert.equal(r.status, 1);
  });

  it("a variable set in the shell still wins over the same name in the files", () => {
    const r = runTool(["--badges"], { GATE_OWNER_BADGE: SHELL_BADGE });

    assert.ok(r.text.includes(`custody verified — signing as ${account}`), r.text);
    assert.ok(r.text.includes(`GATE_OWNER_BADGE ${SHELL_BADGE} not found on the Gateway`), r.text);
    assert.equal(r.status, 1);
  });
});
