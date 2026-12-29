/**
 * Payout sheet: print ONE transaction manifest that pays every coin reward
 * still owed. Run by hand. It reads the database and prints; it signs nothing,
 * submits nothing, calls no network, and writes no reward row. It loads no key
 * and no env file: it must not import config/env or config/load-env (which
 * read the server's env files, signing key included), and a test holds it to
 * that. DB_PATH and RADIX_NETWORK are read only from the environment of the
 * command that runs it.
 *
 * From server/, with DB_PATH naming the game database and RADIX_NETWORK set
 * (mainnet or stokenet), run this file with tsx and give it the prize account
 * address as the one argument. Optional: `--exclude 12,15` holds those reward
 * ids back for this week.
 *
 * ONE SHEET, ONE SEND, ONE RECORD. The sheet lists every reward not yet
 * recorded as sent. After the transaction commits, record the reward ids with
 * POST /api/admin/rewards/sent BEFORE running this again: a second sheet made
 * before the first is recorded pays the same rewards twice. If the record
 * call answers that some players were not paid (a refused deposit is
 * refunded), record the ids it lists as paid, then run the sheet again for
 * the rest.
 *
 * stdout: the manifest only, so it can be redirected to a file.
 * stderr: who gets what, what was left out and why, and the reward ids to
 *         record with POST /api/admin/rewards/sent once the transaction has
 *         committed.
 *
 * The manifest withdraws from the prize account, gives each player a
 * refund-on-refusal deposit, and returns anything refused to the prize
 * account. It has no fee line: paste it into the wallet that holds the prize
 * account, which adds the fee. services/payout.ts holds the rules.
 *
 * Not done here, on purpose: it does not check that the prize account holds
 * the totals, and it does not preview the manifest against the ledger. The
 * wallet's own preview is the check before signing.
 */

import fs from "fs";
import { getDb, closeDb } from "../db/connection";
import { listOwedRewards, listTokenResources } from "../db/queries/admin-rewards";
import { buildPayoutSheet, networkIdFor, type PayoutSheet } from "../services/payout";

const NETWORKS = ["mainnet", "stokenet"] as const;

/** RADIX_NETWORK from the command's own environment; nothing else is accepted. */
export function readNetwork(env: NodeJS.ProcessEnv = process.env): (typeof NETWORKS)[number] {
  const raw = (env.RADIX_NETWORK || "").trim().toLowerCase();
  const network = NETWORKS.find((n) => n === raw);
  if (!network) throw new Error(`RADIX_NETWORK must be mainnet or stokenet (got "${raw}")`);
  return network;
}

export function parseArgs(argv: string[]): { prizeAccount: string; exclude: Set<number> } {
  let prizeAccount = "";
  const exclude = new Set<number>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--exclude") {
      for (const part of (argv[++i] ?? "").split(",")) {
        const id = Number(part);
        if (!Number.isSafeInteger(id) || id <= 0) {
          throw new Error(`--exclude takes reward ids, e.g. 12,15 (got "${part}")`);
        }
        exclude.add(id);
      }
    } else if (!prizeAccount && !arg.startsWith("-")) {
      prizeAccount = arg;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  if (!prizeAccount) throw new Error("usage: payout-sheet <prize account address> [--exclude id,id]");
  return { prizeAccount, exclude };
}

/** The human-readable half of the sheet (stderr). */
export function describeSheet(sheet: PayoutSheet, network: string): string[] {
  const out = [`Payout sheet (${network}). Nothing has been sent.`, ""];
  if (sheet.lines.length === 0) {
    out.push("Nothing to pay.");
  } else {
    out.push("Pays:");
    for (const line of sheet.lines) {
      out.push(`  ${line.amount} ${line.token_name} -> ${line.address}  (reward ${line.reward_ids.join(", ")})`);
    }
    out.push("", "The prize account must hold:");
    for (const total of sheet.totals) out.push(`  ${total.amount} ${total.token_name}  (${total.resource})`);
    out.push("", `Reward ids to record once the transaction has committed: ${JSON.stringify(sheet.reward_ids)}`);
    out.push(
      "Record them with POST /api/admin/rewards/sent BEFORE running this sheet again:",
      "a second sheet made before the first is recorded pays the same rewards twice."
    );
  }
  if (sheet.skipped.length > 0) {
    out.push("", "Left out:");
    for (const skip of sheet.skipped) {
      out.push(`  reward ${skip.reward_id} (${skip.token_name}, ${skip.address}): ${skip.reason}`);
    }
  }
  return out;
}

async function main(): Promise<void> {
  const { prizeAccount, exclude } = parseArgs(process.argv.slice(2));
  const network = readNetwork();
  if (!process.env.DB_PATH) throw new Error("DB_PATH is not set: name the game database to read");
  // getDb() would create an empty database at a wrong path; refuse instead.
  if (!fs.existsSync(process.env.DB_PATH)) throw new Error(`no database at DB_PATH (${process.env.DB_PATH})`);

  let sheet: PayoutSheet;
  try {
    getDb();
    sheet = await buildPayoutSheet({
      owed: listOwedRewards(),
      resources: listTokenResources(),
      prizeAccount,
      networkId: networkIdFor(network),
      excludeIds: exclude,
    });
  } finally {
    closeDb();
  }

  for (const line of describeSheet(sheet, network)) process.stderr.write(`${line}\n`);
  if (sheet.manifest) process.stdout.write(`${sheet.manifest}\n`);
}

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`payout-sheet: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
