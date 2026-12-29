// Reward vault engine — distributes meme coins through gameplay triggers

import { getDb } from "../db/connection";

export interface RewardDrop {
  token_name: string;
  amount: number;
  trigger_type: string;
  trigger_detail: string;
}

/**
 * Global kill switch for reward accrual.
 *
 * Phase 1 of the game tracks earned rewards in the DB (`reward_history`) but
 * the on-chain distribution isn't wired yet — the vault component has no
 * MEME balance. Until Phase 2 is ready, set `REWARDS_ENABLED=false` in the
 * server env to stop accrual so we don't build up unbacked IOUs.
 *
 * Default: enabled (backwards-compatible with existing deployments).
 */
export function rewardsEnabled(): boolean {
  return process.env.REWARDS_ENABLED !== "false";
}

// Default milestone thresholds (boards completed → reward amount)
const DEFAULT_MILESTONES = [
  { boards: 10, amount: 5 },
  { boards: 25, amount: 15 },
  { boards: 50, amount: 30 },
  { boards: 100, amount: 50 },
  { boards: 250, amount: 100 },
  { boards: 500, amount: 200 },
  { boards: 1000, amount: 500 },
];

/** Coins are sent by hand to a wallet, so a guest accrues nothing: it could
 *  never be sent, and would still be deducted from the vault. */
function canReceiveCoins(address: string): boolean {
  return address.startsWith("account_");
}

export interface Milestone {
  boards: number;
  amount: number;
}

export function isMilestone(m: unknown): m is Milestone {
  const { boards, amount } = (m ?? {}) as Partial<Milestone>;
  return (
    Number.isInteger(boards) && (boards as number) > 0 &&
    typeof amount === "number" && Number.isFinite(amount) && amount > 0
  );
}

/** Stored config → usable milestones. This runs inside the player's finishing
 *  roll, so a bad row is logged and skipped, never thrown. */
export function parseMilestones(tokenName: string, stored: string | null): Milestone[] {
  if (!stored) return DEFAULT_MILESTONES;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch {
    parsed = null;
  }
  const valid = Array.isArray(parsed) ? parsed.filter(isMilestone) : [];
  if (!Array.isArray(parsed) || valid.length !== parsed.length) {
    console.warn(`[rewards] skipping invalid milestone_config entries for ${tokenName}`);
  }
  return valid;
}

// Lucky drops and the weekly tournament are retired. A coin gift is fixed and
// published: it depends on how many boards a wallet has finished (the
// `milestone` rule below), never on a dice result, a random draw or a place on
// a leaderboard. The amount is the published one, or what is left of the loaded
// coin if that is less. A `lucky_drop` or `tournament` row left in
// `reward_config` is ignored, and POST /api/vault/setup refuses new ones.

/** The only rule that can accrue a coin gift. */
export const REWARD_TRIGGERS = ["milestone"] as const;

/** Rules that used to exist. Setup refuses them by name with a reason. */
export const RETIRED_TRIGGERS: Record<string, string> = {
  lucky_drop: "lucky_drop is retired: coin gifts are fixed per finished board. Use trigger_type milestone.",
  tournament: "tournament is retired: coin gifts do not depend on a leaderboard place. Use trigger_type milestone.",
};

/**
 * Check and award milestone rewards on board completion.
 * Checks player's total_boards against configured milestones.
 */
export function checkMilestoneRewards(address: string, totalBoards: number, boardId: number): RewardDrop[] {
  if (!rewardsEnabled() || !canReceiveCoins(address)) return [];
  const db = getDb();
  const drops: RewardDrop[] = [];

  const configs = db.prepare(`
    SELECT rc.*, vb.remaining
    FROM reward_config rc
    JOIN vault_balances vb ON vb.token_name = rc.token_name
    WHERE rc.trigger_type = 'milestone'
      AND rc.enabled = 1
      AND vb.remaining > 0
  `).all() as any[];

  for (const config of configs) {
    const milestones = parseMilestones(config.token_name, config.milestone_config);
    const milestone = milestones.find((m) => m.boards === totalBoards);
    if (!milestone) continue;

    const amount = Math.min(milestone.amount, config.remaining);
    if (amount <= 0) continue;

    // Check if already awarded this milestone for this token
    const existing = db.prepare(`
      SELECT id FROM reward_history
      WHERE radix_address = ? AND token_name = ? AND trigger_type = 'milestone' AND trigger_detail = ?
    `).get(address, config.token_name, `${totalBoards} boards`);

    if (existing) continue;

    db.prepare(`
      INSERT INTO reward_history (radix_address, token_name, amount, trigger_type, trigger_detail, board_id, status)
      VALUES (?, ?, ?, 'milestone', ?, ?, 'pending')
    `).run(address, config.token_name, amount, `${totalBoards} boards`, boardId);

    db.prepare(`
      UPDATE vault_balances SET total_distributed = total_distributed + ?, updated_at = strftime('%s','now')
      WHERE token_name = ?
    `).run(amount, config.token_name);

    drops.push({
      token_name: config.token_name,
      amount,
      trigger_type: "milestone",
      trigger_detail: `${totalBoards} boards`,
    });
  }

  return drops;
}

/**
 * Get pending (unclaimed) rewards for a player.
 */
export function getPendingRewards(address: string) {
  const db = getDb();
  return db.prepare(`
    SELECT id, token_name, amount, trigger_type, trigger_detail, created_at
    FROM reward_history
    WHERE radix_address = ? AND status = 'pending'
    ORDER BY created_at DESC
  `).all(address);
}

/**
 * Get reward history for a player (all statuses).
 */
export function getRewardHistory(address: string, limit = 50) {
  const db = getDb();
  return db.prepare(`
    SELECT id, token_name, amount, trigger_type, trigger_detail, status, created_at, claimed_at, sent_at, tx_id
    FROM reward_history
    WHERE radix_address = ?
    ORDER BY created_at DESC
    LIMIT ?
  `).all(address, limit);
}
