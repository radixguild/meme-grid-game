// Operator-side writes: task roll grants, and the record of coins sent by hand.
// Nothing here touches the chain. The route that records a send checks the
// transaction on the Gateway first (routes/admin.ts, services/payout.ts).

import { getDb } from "../connection";
import { getOrCreatePlayer } from "./players";
import { creditRolls } from "./roll-credits";
import { toUnits, type ExpectedDeposit } from "../../services/payout";

/** A player's first task grant: one full board. */
export const FIRST_TASK_ROLLS_CAP = 90;
/** Every later grant. */
export const LATER_TASK_ROLLS_CAP = 10;

export type GrantResult =
  | { ok: true; applied: boolean }
  | { ok: false; error: string };

/**
 * Credit task rolls, once per (player, taskRef). Creates the player row if
 * needed; `starting_balance_credited` stays 0, so the free starting rolls still
 * arrive on the first visit.
 */
export function grantTaskRolls(address: string, rolls: number, taskRef: string): GrantResult {
  const db = getDb();
  return db.transaction((): GrantResult => {
    const prior = db
      .prepare("SELECT source_ref FROM roll_credits WHERE radix_address = ? AND source = 'guild_task'")
      .all(address) as Array<{ source_ref: string | null }>;
    // Replay first: repeating the first grant must not trip the later-grant cap.
    if (prior.some((r) => r.source_ref === taskRef)) return { ok: true, applied: false };

    const cap = prior.length === 0 ? FIRST_TASK_ROLLS_CAP : LATER_TASK_ROLLS_CAP;
    if (!Number.isInteger(rolls) || rolls < 1 || rolls > cap) {
      return { ok: false, error: `rolls must be a whole number from 1 to ${cap} for this player` };
    }

    getOrCreatePlayer(address);
    const result = creditRolls({ address, amount: rolls, source: "guild_task", sourceRef: taskRef });
    return { ok: true, applied: result.applied };
  })();
}

export interface OwedReward {
  id: number;
  token_name: string;
  amount: number;
  trigger_type: string;
  trigger_detail: string | null;
  status: "pending" | "claimed";
  created_at: number;
}

export interface OwedPlayer {
  address: string;
  /** false for guests: they have no wallet to receive coins. */
  sendable: boolean;
  totals: Record<string, number>;
  rewards: OwedReward[];
}

/** Every reward not yet sent, grouped by player. 'claimed' is still owed. */
export function listOwedRewards(): OwedPlayer[] {
  const rows = getDb()
    .prepare(
      `SELECT id, radix_address, token_name, amount, trigger_type, trigger_detail, status, created_at
         FROM reward_history WHERE status IN ('pending', 'claimed')
        ORDER BY radix_address, id`
    )
    .all() as Array<OwedReward & { radix_address: string }>;

  const players = new Map<string, OwedPlayer>();
  for (const { radix_address, ...reward } of rows) {
    let p = players.get(radix_address);
    if (!p) {
      p = { address: radix_address, sendable: radix_address.startsWith("account_"), totals: {}, rewards: [] };
      players.set(radix_address, p);
    }
    p.rewards.push(reward);
    p.totals[reward.token_name] =
      Math.round(((p.totals[reward.token_name] ?? 0) + reward.amount) * 100) / 100;
  }
  return [...players.values()];
}

export type MarkSentResult =
  | { ok: true; marked: number; already: number }
  | { ok: false; error: string };

/** token_name → resource address on record (vault_balances), for the payout sheet. */
export function listTokenResources(): Record<string, string | null> {
  const rows = getDb()
    .prepare("SELECT token_name, token_resource FROM vault_balances")
    .all() as Array<{ token_name: string; token_resource: string | null }>;
  return Object.fromEntries(rows.map((r) => [r.token_name, r.token_resource]));
}

/**
 * What `txId` must have deposited for `ids` to count as sent: one entry per
 * player per resource, so two coin names that share one resource address are
 * added together and a deposit of one cannot stand for both. A coin with no
 * resource on record is keyed by its name. Rewards already recorded against the same transaction are
 * added in, so one transaction cannot be used twice for the same coins by
 * recording it in two calls. Ids that do not exist are left to markRewardsSent.
 */
export function expectedDepositsFor(ids: number[], txId: string): ExpectedDeposit[] {
  const unique = [...new Set(ids)];
  const rows = getDb()
    .prepare(
      `SELECT h.id, h.radix_address, h.token_name, h.amount, vb.token_resource
         FROM reward_history h
         LEFT JOIN vault_balances vb ON vb.token_name = h.token_name
        WHERE h.id IN (${unique.map(() => "?").join(",")})
           OR (h.status = 'distributed' AND h.tx_id = ?)
        ORDER BY h.id`
    )
    .all(...unique, txId) as Array<{
      id: number; radix_address: string; token_name: string; amount: number; token_resource: string | null;
    }>;

  const out = new Map<string, ExpectedDeposit>();
  for (const row of rows) {
    const units = toUnits(row.amount);
    if (units === null) throw new Error(`reward ${row.id} has an amount that is not a positive number`);
    const resource = row.token_resource || null;
    const key = `${row.radix_address}|${resource ?? `name:${row.token_name}`}`;
    const entry = out.get(key);
    if (entry) {
      entry.units += units;
      entry.reward_ids.push(row.id);
      if (!entry.token_name.split("/").includes(row.token_name)) entry.token_name += `/${row.token_name}`;
    } else {
      out.set(key, {
        address: row.radix_address,
        token_name: row.token_name,
        resource,
        units,
        reward_ids: [row.id],
      });
    }
  }
  return [...out.values()];
}

/**
 * All or nothing: every id is checked before any row changes. With `dryRun`
 * the checks run and nothing is written, so the route can refuse a bad request
 * before it asks the Gateway anything.
 */
export function markRewardsSent(ids: number[], txId: string, opts: { dryRun?: boolean } = {}): MarkSentResult {
  const db = getDb();
  return db.transaction((): MarkSentResult => {
    const get = db.prepare("SELECT radix_address, status, tx_id FROM reward_history WHERE id = ?");
    const todo: number[] = [];
    let already = 0;
    for (const id of new Set(ids)) {
      const row = get.get(id) as { radix_address: string; status: string; tx_id: string | null } | undefined;
      if (!row) return { ok: false, error: `reward ${id} does not exist` };
      if (!row.radix_address.startsWith("account_")) {
        return { ok: false, error: `reward ${id} belongs to a guest, who has no wallet` };
      }
      if (row.status === "distributed") {
        if (row.tx_id !== txId) return { ok: false, error: `reward ${id} is already marked sent` };
        already++;
      } else {
        todo.push(id);
      }
    }
    if (opts.dryRun) return { ok: true, marked: todo.length, already };
    const mark = db.prepare(
      `UPDATE reward_history SET status = 'distributed', tx_id = ?, sent_at = strftime('%s','now')
        WHERE id = ?`
    );
    for (const id of todo) mark.run(txId, id);
    return { ok: true, marked: todo.length, already };
  })();
}
