import { getDb } from "../connection";
import { LEVELS, getLevel, getNextLevelXp } from "../../game/levels";
import { creditXp } from "./xp-credits";
import { creditRolls } from "./roll-credits";

export interface Player {
  radix_address: string;
  display_name: string | null;
  level: number;
  xp: number;
  meme_balance: number;
  total_meme_deposited: number;
  total_meme_spent: number;
  total_boards: number;
  total_rolls: number;
  best_score: number;
  streak_current: number;
  streak_longest: number;
  streak_last_date: string | null;
  pity_counter: number;
  starting_balance_credited: number;
  created_at: number;
  last_active: number;
}

export function getPlayer(address: string): Player | null {
  return getDb().prepare("SELECT * FROM players WHERE radix_address = ?").get(address) as Player | null;
}

export function getOrCreatePlayer(address: string): Player {
  const existing = getPlayer(address);
  if (existing) return existing;

  getDb()
    .prepare("INSERT INTO players (radix_address) VALUES (?)")
    .run(address);
  return getPlayer(address)!;
}

// Level-up bonus in ROLLS. Only level 2 pays: it lands mid-way through a first
// board and is why a 90 roll grant is enough to finish it. Levels 3 to 10 pay
// nothing, so a roll stays a receipt for work and not something the game hands
// out. XP can arrive from a roll or from an achievement unlock, so both paths
// call payLevelUpBonus.
export const LEVEL_UP_ROLLS: Readonly<Record<number, number>> = {
  2: 25, // Lurker
};

/**
 * Pay every paying level above `fromLevel` up to `toLevel`; one XP award can
 * cross several. `sourceRef` is the level, so the ledger's unique index pays each
 * level once per player, permanently. creditRolls opens a savepoint inside
 * whichever transaction the caller already holds.
 */
export function payLevelUpBonus(address: string, fromLevel: number, toLevel: number): void {
  for (let level = fromLevel + 1; level <= toLevel; level++) {
    const amount = LEVEL_UP_ROLLS[level];
    if (!amount) continue;
    const name = LEVELS.find((l) => l.level === level)?.name;
    creditRolls({
      address,
      amount,
      source: "level_up",
      sourceRef: `level:${level}`,
      note: `Reached level ${level} (${name})`,
    });
  }
}

export function updatePlayerAfterRoll(
  address: string,
  xpGained: number,
  memeSpent: number
): Player {
  const db = getDb();
  const player = getPlayer(address)!;
  const oldLevel = getLevel(player.xp);

  // XP is credited through the seam (queries/xp-credits.ts) so every XP
  // mutation — roll-path or achievement — flows through the same single,
  // ledgered function. `xpGained` is 0 for calls that only spend MEME (e.g.
  // board/new, power-up activation), and creditXp() requires amount > 0, so
  // skip it rather than treat 0 as a no-op credit; newLevel then stays at the
  // player's current level, matching the previous behavior exactly.
  let newLevel = oldLevel;
  if (xpGained > 0) {
    const xpResult = creditXp({ address, amount: xpGained, source: "roll" });
    if (xpResult.applied && xpResult.newLevel !== undefined) {
      newLevel = getLevel(xpResult.newXp!);
    }
  }

  db.prepare(`
    UPDATE players SET
      meme_balance = meme_balance - ?,
      total_meme_spent = total_meme_spent + ?,
      total_rolls = total_rolls + 1,
      last_active = strftime('%s','now')
    WHERE radix_address = ?
  `).run(memeSpent, memeSpent, address);

  // After the debit, so a level-up paid on the roll that spent the last ROLL
  // still lands.
  payLevelUpBonus(address, oldLevel.level, newLevel.level);

  return getPlayer(address)!;
}

export function updatePlayerBoardComplete(address: string, score: number): void {
  const db = getDb();
  db.prepare(`
    UPDATE players SET
      total_boards = total_boards + 1,
      best_score = MAX(best_score, ?),
      last_active = strftime('%s','now')
    WHERE radix_address = ?
  `).run(score, address);
}

export function creditMemeBalance(address: string, amount: number): void {
  getDb().prepare(`
    UPDATE players SET
      meme_balance = meme_balance + ?,
      total_meme_deposited = total_meme_deposited + ?
    WHERE radix_address = ?
  `).run(amount, amount, address);
}

// Credits the free starting balance exactly once per address.
// Uses starting_balance_credited flag for DB-level idempotency —
// safe to call on every GET; repeated calls are no-ops.
export function creditStartingBalanceOnce(address: string, amount: number): boolean {
  const result = getDb().prepare(`
    UPDATE players SET
      meme_balance = meme_balance + ?,
      total_meme_deposited = total_meme_deposited + ?,
      starting_balance_credited = 1
    WHERE radix_address = ? AND starting_balance_credited = 0
  `).run(amount, amount, address);
  return (result.changes as number) > 0;
}

/// The player's own pity counter, for server-side roll logic only.
///
/// Deliberately its own query rather than a field off `getPlayerWithLevelInfo`:
/// that function is the RESPONSE shape and must not carry randomness state, so
/// anything server-side that needs the real value asks for it explicitly.
export function getPityCounter(address: string): number {
  const row = getDb()
    .prepare("SELECT pity_counter FROM players WHERE radix_address = ?")
    .get(address) as { pity_counter: number } | undefined;
  return row?.pity_counter ?? 0;
}

/// The player payload every route ships to the client.
///
/// `pity_counter` is stripped here and nowhere else. It is the game's randomness
/// state — it decides when the next cell completion is forced — so a player who
/// can read it knows exactly how close a guaranteed hit is, which is the same
/// class of leak `PUBLIC_COLUMNS` closes in queries/leaderboard.ts and the same
/// rule CLAUDE.md states: NEVER expose game randomness to client.
///
/// Server-side callers that need the real value use `getPityCounter()`.
export function getPlayerWithLevelInfo(address: string) {
  const player = getPlayer(address);
  if (!player) return null;
  const level = getLevel(player.xp);
  const nextXp = getNextLevelXp(player.xp);
  const { pity_counter: _pity, ...publicPlayer } = player;
  return {
    ...publicPlayer,
    level_name: level.name,
    level_emoji: level.emoji,
    next_level_xp: nextXp,
  };
}
