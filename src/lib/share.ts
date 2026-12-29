// The paste-able result: the board as an emoji grid plus one line of text.
// A finished square shows its type; an unfinished one stays dark, so a pasted
// grid never reveals what is still hidden.

import type { Cell, CellType } from "./types";

const SHARE_EMOJI: Record<CellType, string> = {
  normal: "🟩",
  double_score: "🚀",
  extra_turn: "🎁",
  wild: "🃏",
  rug_pull: "💀",
  pepe_bonus: "🐸",
  otter: "🦦",
  diamond: "💎",
  moon: "🌙",
};

const UNFINISHED = "⬛";

export function boardToEmojiGrid(grid: Cell[][]): string {
  return grid
    .map((row) =>
      row.map((cell) => (cell.completed && cell.type ? SHARE_EMOJI[cell.type] ?? "🟩" : UNFINISHED)).join(""),
    )
    .join("\n");
}

export interface ShareableBoard {
  grid: Cell[][];
  score: number;
  rolls_used: number;
  cells_completed: number;
}

/** One line: squares, rolls, score, and where the game is (when a host is given). */
export function shareLine(board: ShareableBoard, host?: string): string {
  const total = board.grid.reduce((n, row) => n + row.length, 0);
  const parts = [
    `MEME GRID ${board.cells_completed}/${total}`,
    `${board.rolls_used} ${board.rolls_used === 1 ? "roll" : "rolls"}`,
    `score ${board.score}`,
  ];
  if (host) parts.push(host);
  return parts.join(" · ");
}

/** The whole paste: one line of text, then the grid. */
export function shareText(board: ShareableBoard, host?: string): string {
  return `${shareLine(board, host)}\n${boardToEmojiGrid(board.grid)}`;
}
