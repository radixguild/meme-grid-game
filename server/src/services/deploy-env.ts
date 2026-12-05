/**
 * Side-effect import for the standalone deploy tools (deploy-mint-gate.ts,
 * deploy-nfts.ts, deploy-meme-token.ts): loads server/secrets.env and
 * server/.env into process.env.
 *
 * Import it FIRST, above "./signer". signer.ts fixes the network, the Gateway
 * URL and the signing account from process.env when it is evaluated, and
 * imports are hoisted above a module's own statements: a dotenv call in the
 * tool's body runs after signer.ts, so with the env only in the files the tool
 * saw no account and took the network for Stokenet.
 * __tests__/deploy-mint-gate-env.test.ts pins the order.
 *
 * This project's own files ONLY, at fixed paths next to the server: never
 * another project's secrets (see config/load-env.ts). MEME GRID is standalone
 * and must not read /opt/<deploy-root>/** (another project's deploy root) or
 * ~/.secrets/**.
 *
 * Neither file overrides a variable that is already set, so a value given in
 * the shell (RADIX_NETWORK, the GATE_* inputs) wins over the files, and
 * secrets.env wins over .env. That is what these tools did before this module
 * existed. The server itself loads through config/load-env.ts, which differs:
 * there secrets.env overrides everything, and a test run loads no file.
 */
import path from "path";
import fs from "fs";
import dotenv from "dotenv";

for (const f of [
  path.join(__dirname, "../../secrets.env"),
  path.join(__dirname, "../../.env"),
]) {
  if (fs.existsSync(f)) dotenv.config({ path: f, override: false });
}
