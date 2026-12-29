export interface Level {
  level: number;
  name: string;
  emoji: string;
  xp: number;
}

// Levels 3 to 10 are paced in boards, not minutes: one finished board is about
// 5,000 XP from play, so these sit at roughly 3, 6, 10, 15, 25, 40, 60 and 100
// boards. Level 2 stays at 2,000 XP (mid-way through a first board) and is the
// only level that pays rolls: see LEVEL_UP_ROLLS below.
export const LEVELS: Level[] = [
  { level: 1, name: "Normie", emoji: "\ud83d\udc64", xp: 0 },
  { level: 2, name: "Lurker", emoji: "\ud83d\udc40", xp: 2000 },
  { level: 3, name: "Degen", emoji: "\ud83c\udfb0", xp: 15000 },
  { level: 4, name: "Diamond Hands", emoji: "\ud83d\udc8e", xp: 30000 },
  { level: 5, name: "Whale", emoji: "\ud83d\udc33", xp: 50000 },
  { level: 6, name: "Chad", emoji: "\ud83d\uddff", xp: 75000 },
  { level: 7, name: "Gigabrain", emoji: "\ud83e\udde0", xp: 125000 },
  { level: 8, name: "Based", emoji: "\ud83c\udfe2", xp: 200000 },
  { level: 9, name: "Sigma", emoji: "\u26a1", xp: 300000 },
  { level: 10, name: "Meme Lord", emoji: "\ud83d\udc51", xp: 500000 },
];

export function getLevel(xp: number): Level {
  for (let i = LEVELS.length - 1; i >= 0; i--) {
    if (xp >= LEVELS[i].xp) return LEVELS[i];
  }
  return LEVELS[0];
}

export function getNextLevelXp(xp: number): number | null {
  const current = getLevel(xp);
  const next = LEVELS.find((l) => l.level === current.level + 1);
  return next ? next.xp : null;
}

// Level-up bonus in ROLLS. Only level 2 pays: it lands mid-way through a first
// board and is why a 90 roll grant is enough to finish it. Levels 3 to 10 pay
// nothing, so a roll stays a receipt for work and not something the game hands
// out. Paid by payLevelUpBonus in db/queries/players.ts. Kept in this file,
// which imports nothing, so the page's tests can compare their copy with it.
export const LEVEL_UP_ROLLS: Readonly<Record<number, number>> = {
  2: 25, // Lurker
};
