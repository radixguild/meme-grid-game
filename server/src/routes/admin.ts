import { Router } from "express";
import { getDb } from "../db/connection";
import { getTotalPlayers, getTotalBoards } from "../db/queries/leaderboard";
import { adminAuth } from "../middleware/admin-auth";
import { validateAddress } from "../middleware/validate";
import { grantTaskRolls, listOwedRewards, markRewardsSent, expectedDepositsFor } from "../db/queries/admin-rewards";
import { getTransactionDetails } from "../services/gateway";
import { evaluatePayoutTransaction } from "../services/payout";
import { getNetwork } from "../config/env";
import { getMintWatchStatus } from "../services/mint-gate-watch";

const router = Router();

/**
 * The `system` block of GET /api/admin/stats. Exported as a pure function
 * so a test can call it without spinning up the route/DB, and so this is
 * the one place that decides what the admin panel is told about the
 * server's own configuration.
 *
 * `network` MUST come from getNetwork() (server/src/config/env.ts), not
 * from NEXT_PUBLIC_NETWORK or a hardcoded default. NEXT_PUBLIC_NETWORK is a
 * frontend build-time var that is never present in the server's own env, so
 * reading it here — or falling back to a literal "mainnet" — reported a
 * fabricated "mainnet" on every deployment regardless of the RADIX_NETWORK
 * the server actually booted with, including a stokenet box.
 */
export function systemInfo() {
  return {
    version: "0.1.0",
    uptime: process.uptime(),
    network: getNetwork() ?? "unknown",
    vault_component: process.env.VAULT_COMPONENT || null,
    meme_resource: process.env.MEME_RESOURCE || null,
  };
}

// GET /api/admin/stats — full system stats
router.get("/admin/stats", adminAuth, (_req, res) => {
  const db = getDb();

  const players = getTotalPlayers();
  const boards = getTotalBoards();

  const totalRolls = (db.prepare("SELECT SUM(total_rolls) as total FROM players").get() as any)?.total ?? 0;
  const totalMemeDeposited = (db.prepare("SELECT SUM(total_meme_deposited) as total FROM players").get() as any)?.total ?? 0;
  const totalMemeSpent = (db.prepare("SELECT SUM(total_meme_spent) as total FROM players").get() as any)?.total ?? 0;
  const activeBoards = (db.prepare("SELECT COUNT(*) as count FROM boards WHERE status = 'active'").get() as any)?.count ?? 0;
  const abandonedBoards = (db.prepare("SELECT COUNT(*) as count FROM boards WHERE status = 'abandoned'").get() as any)?.count ?? 0;
  const totalAchievements = (db.prepare("SELECT COUNT(*) as count FROM achievements").get() as any)?.count ?? 0;
  const totalNfts = (db.prepare("SELECT COUNT(*) as count FROM nft_unlocks").get() as any)?.count ?? 0;
  const totalDeposits = (db.prepare("SELECT COUNT(*) as count FROM deposits").get() as any)?.count ?? 0;
  const totalPowerUps = (db.prepare("SELECT SUM(quantity) as total FROM powerups").get() as any)?.total ?? 0;
  const highestScore = (db.prepare("SELECT MAX(score) as max FROM boards WHERE status = 'completed'").get() as any)?.max ?? 0;
  const avgScore = (db.prepare("SELECT AVG(score) as avg FROM boards WHERE status = 'completed'").get() as any)?.avg ?? 0;

  // Recent activity
  const recentPlayers = db.prepare("SELECT radix_address, level, xp, meme_balance, total_rolls, last_active FROM players ORDER BY last_active DESC LIMIT 10").all();
  const recentBoards = db.prepare("SELECT id, radix_address, score, rolls_used, cells_completed, status, created_at FROM boards ORDER BY id DESC LIMIT 10").all();

  res.json({
    ok: true,
    system: systemInfo(),
    stats: {
      players,
      boards_completed: boards,
      boards_active: activeBoards,
      boards_abandoned: abandonedBoards,
      total_rolls: totalRolls,
      total_meme_deposited: totalMemeDeposited,
      total_meme_spent: totalMemeSpent,
      total_achievements: totalAchievements,
      total_nfts: totalNfts,
      total_deposits: totalDeposits,
      total_powerups: totalPowerUps,
      highest_score: highestScore,
      avg_score: Math.round(avgScore),
    },
    recent_players: recentPlayers,
    recent_boards: recentBoards,
    // Mint-gate watcher findings (services/mint-gate-watch.ts); mode "off" until NFT_MINT_WATCH is set.
    mint_watch: getMintWatchStatus(),
  });
});

// POST /api/admin/players/:address/rolls — body {rolls, task_ref}
router.post("/admin/players/:address/rolls", adminAuth, validateAddress, (req, res) => {
  const { address } = req.params;
  const { rolls, task_ref } = req.body ?? {};
  if (typeof task_ref !== "string" || !/^[A-Za-z0-9][A-Za-z0-9:._/#-]{0,99}$/.test(task_ref)) {
    res.status(400).json({ ok: false, error: "task_ref required: 1-100 of letters, digits and : . _ / # -" });
    return;
  }
  const result = grantTaskRolls(address, rolls, task_ref);
  res.status(result.ok ? 200 : 400).json(result);
});

// GET /api/admin/rewards/pending — coin rewards not yet sent, per player
router.get("/admin/rewards/pending", adminAuth, (_req, res) => {
  res.json({ ok: true, players: listOwedRewards() });
});

// POST /api/admin/rewards/sent — body {ids, tx_id}. Records a send the operator
// already made by hand; it sends nothing.
//
// Before anything is recorded the transaction is read from the Gateway and
// must be committed as a success, and each player in `ids` must have received
// their coins in it (services/payout.ts evaluatePayoutTransaction). A
// transaction id that is unknown, failed, or still pending is refused with 409
// and nothing changes. If the Gateway cannot be reached the answer is 502 and
// nothing changes: try again.
//
// When the transaction committed but some deposits were refused, the answer is
// 409, nothing changes, and the reply lists `unpaid_reward_ids` (every reward
// in the request that was not paid) and `recordable_ids` (the rewards in the
// request that were paid, or could not be checked): send those again in a
// second call to record them, before the payout sheet is run again.
//
// Not checked here: which account paid, and how old the transaction is. Any
// committed transaction in which each player's balance of the coin went up by
// at least the amount counts.
router.post("/admin/rewards/sent", adminAuth, async (req, res) => {
  const { ids, tx_id } = req.body ?? {};
  if (!Array.isArray(ids) || ids.length === 0 || !ids.every((id) => Number.isSafeInteger(id) && id > 0)) {
    res.status(400).json({ ok: false, error: "ids must be a non-empty array of reward ids" });
    return;
  }
  if (typeof tx_id !== "string" || !/^txid_(rdx|tdx_2_)1[a-z0-9]{20,90}$/.test(tx_id)) {
    res.status(400).json({ ok: false, error: "tx_id must be a Radix transaction id (txid_…)" });
    return;
  }

  // The request's own faults first, so a bad id costs no Gateway call.
  const precheck = markRewardsSent(ids, tx_id, { dryRun: true });
  if (!precheck.ok) {
    res.status(409).json(precheck);
    return;
  }

  let details: unknown;
  try {
    details = await getTransactionDetails(tx_id);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // The Gateway answers 404 for a transaction id it has never committed.
    if (/Gateway error: 404/.test(message)) {
      res.status(409).json({ ok: false, error: "transaction is not committed on the ledger (the Gateway does not know this id)" });
      return;
    }
    res.status(502).json({ ok: false, error: `could not check the transaction on the Gateway (${message}); nothing was recorded` });
    return;
  }

  const check = evaluatePayoutTransaction(details, expectedDepositsFor(ids, tx_id));
  if (!check.ok) {
    if (check.unpaid_reward_ids) {
      // Narrow both lists to this request: the check also covers rewards
      // recorded against the same transaction by an earlier call.
      const asked = [...new Set(ids as number[])].sort((a, b) => a - b);
      const unpaid = new Set(check.unpaid_reward_ids);
      res.status(409).json({
        ok: false,
        error: check.error,
        unpaid_reward_ids: asked.filter((id) => unpaid.has(id)),
        recordable_ids: asked.filter((id) => !unpaid.has(id)),
      });
      return;
    }
    res.status(409).json(check);
    return;
  }

  const result = markRewardsSent(ids, tx_id);
  res.status(result.ok ? 200 : 409).json(
    result.ok
      ? { ...result, deposits_checked: check.deposits_checked, unchecked_tokens: check.unchecked_tokens }
      : result
  );
});

export default router;
