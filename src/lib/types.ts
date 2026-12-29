export type CellType =
  | "normal"
  | "double_score"
  | "extra_turn"
  | "wild"
  | "rug_pull"
  | "pepe_bonus"
  | "otter"
  | "diamond"
  | "moon";

export interface Cell {
  type: CellType | null;
  hits: number;
  threshold: number | null;
  completed: boolean;
}

export interface Board {
  id: number;
  radix_address: string;
  grid: Cell[][];
  score: number;
  rolls_used: number;
  extra_turns: number;
  wild_cards: number;
  status: "active" | "completed" | "abandoned";
  cells_completed: number;
  lines_completed: number;
  patterns_completed: number;
  xray_remaining: number;
  magnet_remaining: number;
  created_at: number;
  completed_at: number | null;
}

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
  // No pity_counter. It is the server's randomness state and is stripped in
  // queries/players.ts getPlayerWithLevelInfo — declaring it here would invite
  // a component to read a field that no longer arrives.
  level_name: string;
  level_emoji: string;
  next_level_xp: number | null;
}

export interface DiceResult {
  value: number;
  label: string;
  bonusXp: number;
}

export interface LineBonus {
  type: "row" | "col" | "diagonal";
  index: number;
  reward: number;
  xp: number;
  label: string;
}

export interface PatternBonus {
  type: string;
  reward: number;
  xp: number;
  label: string;
  emoji: string;
}

export interface RollOutcome {
  dice: DiceResult;
  cellRow: number;
  cellCol: number;
  cellType: CellType;
  oldHits: number;
  newHits: number;
  cellCompleted: boolean;
  scoreChange: number;
  xpEarned: number;
  extraTurn: boolean;
  wildCardEarned: boolean;
  boardCompleted: boolean;
  message: string;
  lines: LineBonus[];
  patterns: PatternBonus[];
  comboMultiplier: number;
  lineBonusScore: number;
  lineBonusXp: number;
  nearMisses: Array<{ type: string; remaining: { row: number; col: number } }>;
  pityBonusXp: number;
}

export interface PowerUpDef {
  type: string;
  name: string;
  emoji: string;
  description: string;
  memeCost: number;
}

export interface NftDef {
  key: string;
  name: string;
  emoji: string;
  rarity: string;
  description: string;
  /**
   * False when the NFT's unlock condition is not implemented server-side, so no
   * player can currently earn it. Optional because an older server build omits
   * the field — treat `undefined` as obtainable rather than hiding the whole
   * catalog if the API is behind the frontend.
   */
  obtainable?: boolean;
  /**
   * True for the kinds that can be minted to a wallet, on the player's request.
   * Every other kind is a record in the app only. Optional for the same reason
   * as `obtainable`: an older server omits it, and then no mint button shows.
   */
  wallet_collectible?: boolean;
}

/** One step of a "Play my rolls" batch (server/src/db/queries/turns.ts). */
export interface PlayStep {
  kind: "roll" | "wild";
  row: number;
  col: number;
  dice: number;
  hits: number;
  completed: boolean;
  /** The square's type once finished; null while it is still hidden. */
  type: CellType | null;
  score: number;
  xp: number;
  cells_completed: number;
}

export interface PlaySummary {
  rolls_played: number;
  wild_cards_played: number;
  rolls_spent: number;
  squares_completed: number;
  score_gained: number;
  xp_gained: number;
  lines: number;
  patterns: number;
  board_completed: boolean;
  stopped: "board_complete" | "out_of_rolls" | "limit";
}

/** A fixed coin gift recorded for the player (server/src/game/rewards.ts). */
export interface RewardDrop {
  token_name: string;
  amount: number;
  trigger_type: string;
  trigger_detail: string;
}

/** What the page keeps from a "Play my rolls" reply to show the end summary. */
export interface PlayReport {
  /** When the batch ended (ms). The page uses it to tell a new report from one it has already shown. */
  at: number;
  /** True when the replay was skipped or motion is reduced: no confetti for this one. */
  quiet: boolean;
  summary: PlaySummary;
  power_ups: number;
  reward_drops: RewardDrop[];
  leveled_up: { new_level: number; level_name: string; level_emoji: string } | null;
  /** True when the batch finished the board's otter square. */
  otter: boolean;
}

export interface LeaderboardEntry {
  radix_address: string;
  display_name: string | null;
  level: number;
  level_name: string;
  level_emoji: string;
  xp: number;
  total_boards: number;
  best_score: number;
  total_rolls: number;
}
