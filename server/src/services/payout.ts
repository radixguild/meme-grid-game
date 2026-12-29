/**
 * Weekly coin payout, signed by hand.
 *
 * Two pure pieces, no network and no key:
 *   buildPayoutSheet           owed rewards → one transaction manifest for the
 *                              operator's wallet (scripts/payout-sheet.ts prints it)
 *   evaluatePayoutTransaction  a committed transaction's details → did every
 *                              player in this batch receive their coins
 *
 * What the manifest does to a real money path: it withdraws each coin's total
 * from the prize account named by the operator, deposits each player's share
 * with `try_deposit_or_refund`, and returns whatever is left on the worktop
 * (refused deposits) to the prize account. One account that refuses deposits
 * therefore cannot fail the batch; its coins come back and its rewards stay
 * owed. There is no fee line: the wallet that signs adds it. Nothing here
 * signs or submits.
 */

import { RadixEngineToolkit, EntityType, NetworkId } from "@radixdlt/radix-engine-toolkit";
import type { OwedPlayer } from "../db/queries/admin-rewards";
import { parseDecimal } from "./tx-verifier";

/** Coin amounts are handled as whole millionths, never as floats. */
const UNIT = 1_000_000;
const UNIT_DIGITS = 6;

/** A stored amount as whole millionths, or null when it is not a usable amount. */
export function toUnits(amount: unknown): number | null {
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) return null;
  const units = Math.round(amount * UNIT);
  return Number.isSafeInteger(units) && units > 0 ? units : null;
}

/** Whole millionths as a manifest Decimal string: no exponent, no trailing zeros. */
export function formatUnits(units: number): string {
  const whole = Math.floor(units / UNIT);
  const frac = String(units % UNIT).padStart(UNIT_DIGITS, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : String(whole);
}

export interface PayoutLine {
  address: string;
  token_name: string;
  resource: string;
  /** Whole millionths of the coin. */
  units: number;
  amount: string;
  reward_ids: number[];
}

export interface PayoutSkip {
  reward_id: number;
  address: string;
  token_name: string;
  reason: string;
}

export interface PayoutSheet {
  lines: PayoutLine[];
  /** Per coin: what the prize account must hold for this sheet. */
  totals: Array<{ token_name: string; resource: string; amount: string }>;
  /** Every reward the manifest pays, for POST /api/admin/rewards/sent. */
  reward_ids: number[];
  skipped: PayoutSkip[];
  /** Empty string when there is nothing to pay. */
  manifest: string;
}

const ACCOUNT_TYPES: ReadonlySet<EntityType> = new Set([
  EntityType.GlobalAccount,
  EntityType.GlobalVirtualSecp256k1Account,
  EntityType.GlobalVirtualEd25519Account,
]);

async function decodes(address: string, networkId: number, types: ReadonlySet<EntityType>): Promise<boolean> {
  try {
    const decoded = await RadixEngineToolkit.Address.decode(address);
    return decoded.networkId === networkId && types.has(decoded.entityType);
  } catch {
    return false;
  }
}

const FUNGIBLE: ReadonlySet<EntityType> = new Set([EntityType.GlobalFungibleResourceManager]);

export function networkIdFor(network: string | null): number {
  return network === "mainnet" ? NetworkId.Mainnet : NetworkId.Stokenet;
}

export interface PayoutSheetInput {
  owed: OwedPlayer[];
  /** token_name → resource address, from vault_balances.token_resource. */
  resources: Record<string, string | null | undefined>;
  prizeAccount: string;
  networkId: number;
  /** Reward ids to hold back this week. */
  excludeIds?: ReadonlySet<number>;
}

/**
 * Build the payout manifest for everything owed.
 *
 * Throws when the prize account is not a checksum-valid account address on
 * this network. A reward is left out, with a reason, when it belongs to a
 * guest, is excluded, has an unusable amount, is owed to the prize account
 * itself, or its coin has no valid resource address on record. Everything
 * else is paid: one bucket per player per coin.
 */
export async function buildPayoutSheet(input: PayoutSheetInput): Promise<PayoutSheet> {
  const { owed, resources, prizeAccount, networkId } = input;
  const exclude = input.excludeIds ?? new Set<number>();

  if (!(await decodes(prizeAccount, networkId, ACCOUNT_TYPES))) {
    throw new Error("prize account is not a valid account address on this network");
  }

  const resourceOk = new Map<string, boolean>();
  const skipped: PayoutSkip[] = [];
  const lines = new Map<string, PayoutLine>();

  for (const player of owed) {
    const playerOk = player.sendable && (await decodes(player.address, networkId, ACCOUNT_TYPES));
    for (const reward of player.rewards) {
      const skip = (reason: string) =>
        skipped.push({ reward_id: reward.id, address: player.address, token_name: reward.token_name, reason });

      if (exclude.has(reward.id)) { skip("held back (excluded)"); continue; }
      if (!player.sendable) { skip("guest: no wallet"); continue; }
      if (!playerOk) { skip("not a valid account address on this network"); continue; }
      if (player.address === prizeAccount) { skip("owed to the prize account itself"); continue; }

      const resource = resources[reward.token_name];
      if (!resource) { skip("no resource address on record for this coin"); continue; }
      if (!resourceOk.has(resource)) resourceOk.set(resource, await decodes(resource, networkId, FUNGIBLE));
      if (!resourceOk.get(resource)) { skip("the coin's resource address is not a fungible resource on this network"); continue; }

      const units = toUnits(reward.amount);
      if (units === null) { skip("amount is not a positive number"); continue; }

      const key = `${player.address}|${resource}`;
      const line = lines.get(key);
      if (line) {
        line.units += units;
        line.amount = formatUnits(line.units);
        line.reward_ids.push(reward.id);
      } else {
        lines.set(key, {
          address: player.address,
          token_name: reward.token_name,
          resource,
          units,
          amount: formatUnits(units),
          reward_ids: [reward.id],
        });
      }
    }
  }

  const all = [...lines.values()];
  const byResource = new Map<string, { token_name: string; units: number; lines: PayoutLine[] }>();
  for (const line of all) {
    const group = byResource.get(line.resource) ?? { token_name: line.token_name, units: 0, lines: [] };
    group.units += line.units;
    group.lines.push(line);
    byResource.set(line.resource, group);
  }

  const parts: string[] = [];
  let bucket = 0;
  for (const [resource, group] of byResource) {
    parts.push(
      `CALL_METHOD\n  Address("${prizeAccount}")\n  "withdraw"\n  Address("${resource}")\n  Decimal("${formatUnits(group.units)}");`
    );
    for (const line of group.lines) {
      bucket++;
      parts.push(
        `TAKE_FROM_WORKTOP\n  Address("${resource}")\n  Decimal("${line.amount}")\n  Bucket("pay_${bucket}");`,
        // None = no authorized-depositor badge. A refused deposit comes back to the worktop.
        `CALL_METHOD\n  Address("${line.address}")\n  "try_deposit_or_refund"\n  Bucket("pay_${bucket}")\n  Enum<0u8>();`
      );
    }
  }
  if (parts.length > 0) {
    // Whatever was refused goes back where it came from.
    parts.push(`CALL_METHOD\n  Address("${prizeAccount}")\n  "deposit_batch"\n  Expression("ENTIRE_WORKTOP");`);
  }

  return {
    lines: all,
    totals: [...byResource].map(([resource, g]) => ({
      token_name: g.token_name,
      resource,
      amount: formatUnits(g.units),
    })),
    reward_ids: all.flatMap((l) => l.reward_ids).sort((a, b) => a - b),
    skipped,
    manifest: parts.join("\n\n"),
  };
}

// ── Checking a payout that was sent ─────────────────────────────────────

/** What one account should have received of one coin in the transaction. */
export interface ExpectedDeposit {
  address: string;
  token_name: string;
  /** null when no resource address is on record: the deposit cannot be checked. */
  resource: string | null;
  units: number;
  reward_ids: number[];
}

export type PayoutCheck =
  | { ok: true; deposits_checked: number; unchecked_tokens: string[] }
  | {
      ok: false;
      error: string;
      /**
       * Set only when the transaction committed but some players were not paid
       * in it. Every reward the transaction did not pay, and every reward it
       * did pay (a reward of a coin with no resource on record is in neither:
       * it could not be checked).
       */
      unpaid_reward_ids?: number[];
      paid_reward_ids?: number[];
    };

const DECIMAL_SCALE = 10n ** 18n;

/**
 * Decide whether a transaction, as the Gateway's /transaction/committed-details
 * returns it, paid `expected`. Pure, so every rule is pinned by a test.
 *
 *   1. The transaction is CommittedSuccess. Anything else is refused.
 *   2. For each expected deposit with a resource on record, the account's net
 *      change of that resource in this transaction is at least the amount.
 *      This matters because the payout manifest refunds a refused deposit: the
 *      transaction still commits, and that player has not been paid. Every
 *      expected deposit is checked before the answer is given, so a refusal
 *      names every player who was not paid and lists the rewards that were.
 *   3. A coin with no resource on record cannot be checked; it is reported in
 *      `unchecked_tokens` and rule 1 is all that stands behind it.
 */
export function evaluatePayoutTransaction(txDetails: any, expected: ExpectedDeposit[]): PayoutCheck {
  const transaction = txDetails?.transaction;
  if (!transaction) return { ok: false, error: "transaction not found on the ledger" };
  const status = transaction.transaction_status;
  if (status !== "CommittedSuccess") {
    return { ok: false, error: `transaction is not committed as a success (status: ${String(status)})` };
  }

  const checkable = expected.filter((e) => e.resource);
  const unchecked = [...new Set(expected.filter((e) => !e.resource).map((e) => e.token_name))];
  if (checkable.length === 0) return { ok: true, deposits_checked: 0, unchecked_tokens: unchecked };

  const changes = transaction.balance_changes?.fungible_balance_changes;
  if (!Array.isArray(changes)) {
    return { ok: false, error: "the Gateway reply has no balance changes, so the deposits cannot be confirmed" };
  }

  const unpaid: ExpectedDeposit[] = [];
  const paid: ExpectedDeposit[] = [];
  for (const want of checkable) {
    let got = 0n;
    for (const c of changes) {
      if (c?.entity_address !== want.address || c?.resource_address !== want.resource) continue;
      const d = parseDecimal(c.balance_change);
      if (d === null) return { ok: false, error: "the Gateway reply has an unreadable balance change" };
      got += d;
    }
    const need = (BigInt(want.units) * DECIMAL_SCALE) / BigInt(UNIT);
    (got < need ? unpaid : paid).push(want);
  }
  if (unpaid.length > 0) {
    const ids = (list: ExpectedDeposit[]) => list.flatMap((e) => e.reward_ids).sort((a, b) => a - b);
    return {
      ok: false,
      error:
        `the transaction did not pay ${unpaid.length} of ${checkable.length} expected deposits ` +
        "(a refused deposit is refunded to the prize account): " +
        unpaid
          .map((e) => `reward ${e.reward_ids.join(", ")}: ${formatUnits(e.units)} ${e.token_name} to ${e.address}`)
          .join("; "),
      unpaid_reward_ids: ids(unpaid),
      paid_reward_ids: ids(paid),
    };
  }
  return { ok: true, deposits_checked: checkable.length, unchecked_tokens: unchecked };
}
