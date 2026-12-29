// What the board shows about progress: the treat track and the four quarters.
// Pure functions, so the page and the tests read the same numbers.

/**
 * Squares-finished counts at which the server hands out a power-up.
 * Mirrors MILESTONE_AWARDS in server/src/game/powerup-drops.ts, which is what
 * actually pays; src/lib/__tests__/board-progress.test.ts pins the two together.
 */
export const TREATS: ReadonlyArray<{ at: number; name: string; emoji: string }> = [
  { at: 8, name: "X-Ray", emoji: "🔍" },
  { at: 16, name: "Re-Roll", emoji: "🔄" },
  { at: 24, name: "Cell Swap", emoji: "🔀" },
  { at: 32, name: "Magnet", emoji: "🧲" },
  { at: 48, name: "Re-Roll", emoji: "🔄" },
  { at: 56, name: "Row Bomb", emoji: "💣" },
];

/** Squares on a board. */
export const BOARD_SQUARES = 64;

/**
 * The board in four named quarters of 16 squares each, counted by squares
 * finished (rolls land on random squares, so a quarter is a share of the
 * picture uncovered, not a corner of the board). The names are display text
 * only and can be changed here without touching anything else.
 */
export const QUARTERS: ReadonlyArray<{ name: string; from: number; to: number }> = [
  { name: "First look", from: 0, to: 16 },
  { name: "Half seen", from: 16, to: 32 },
  { name: "Nearly there", from: 32, to: 48 },
  { name: "Full picture", from: 48, to: 64 },
];

export interface TreatStatus {
  /** The next treat, or null when the last one has been passed. */
  next: { at: number; name: string; emoji: string } | null;
  /** Squares still to finish before it. 0 when there is none left. */
  squaresToGo: number;
}

export function nextTreat(squaresFinished: number): TreatStatus {
  const next = TREATS.find((t) => t.at > squaresFinished) ?? null;
  return { next, squaresToGo: next ? next.at - squaresFinished : 0 };
}

export interface QuarterStatus {
  name: string;
  /** Squares of this quarter finished, 0 to 16. */
  done: number;
  size: number;
  complete: boolean;
  /** True for the quarter being filled now. */
  current: boolean;
}

export function quarterStatus(squaresFinished: number): QuarterStatus[] {
  const n = Math.max(0, Math.min(BOARD_SQUARES, squaresFinished));
  return QUARTERS.map((q) => {
    const size = q.to - q.from;
    const done = Math.max(0, Math.min(size, n - q.from));
    return {
      name: q.name,
      done,
      size,
      complete: done === size,
      current: n >= q.from && n < q.to,
    };
  });
}

/** How many quarters are complete at this count: 0 to 4. */
export function quartersComplete(squaresFinished: number): number {
  return quarterStatus(squaresFinished).filter((q) => q.complete).length;
}

/** "Next treat in N squares" as one line, or the line shown after the last treat. */
export function treatLine(squaresFinished: number): string {
  const { next, squaresToGo } = nextTreat(squaresFinished);
  if (!next) {
    const left = BOARD_SQUARES - squaresFinished;
    return left > 0 ? `All treats collected. ${left} ${left === 1 ? "square" : "squares"} to the full picture.` : "Full picture uncovered.";
  }
  return `Next treat in ${squaresToGo} ${squaresToGo === 1 ? "square" : "squares"}: ${next.emoji} ${next.name}`;
}
