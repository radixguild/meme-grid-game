/**
 * The paste-able result: an emoji grid plus one line of text.
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { boardToEmojiGrid, shareLine, shareText } from "../share";
import type { Cell, CellType } from "../types";

function cell(type: CellType | null, completed: boolean): Cell {
  return { type, hits: completed ? 1 : 0, threshold: completed ? 1 : null, completed };
}

function board(fill: (row: number, col: number) => Cell): Cell[][] {
  return Array.from({ length: 8 }, (_, r) => Array.from({ length: 8 }, (_, c) => fill(r, c)));
}

describe("emoji grid", () => {
  test("is eight lines of eight squares", () => {
    const text = boardToEmojiGrid(board(() => cell("normal", true)));
    const lines = text.split("\n");
    assert.equal(lines.length, 8);
    for (const line of lines) assert.equal(Array.from(line).length, 8);
  });

  test("a finished square shows its type and an unfinished one stays dark", () => {
    const grid = board((r, c) => {
      if (r === 0 && c === 0) return cell("otter", true);
      if (r === 0 && c === 1) return cell("moon", true);
      if (r === 0 && c === 2) return cell("rug_pull", true);
      return cell(null, false);
    });
    const first = boardToEmojiGrid(grid).split("\n")[0];
    assert.equal(first, "🦦🌙💀⬛⬛⬛⬛⬛");
  });

  test("an unfinished square never shows its type, even when the page knows it", () => {
    // X-Ray sends the type of unfinished squares to the page.
    const grid = board(() => ({ type: "diamond", hits: 1, threshold: 2, completed: false }));
    assert.ok(!boardToEmojiGrid(grid).includes("💎"));
  });
});

describe("share text", () => {
  const done = { grid: board(() => cell("normal", true)), score: 1240, rolls_used: 92, cells_completed: 64 };

  test("the line gives squares, rolls and score", () => {
    assert.equal(shareLine(done), "MEME GRID 64/64 · 92 rolls · score 1240");
  });

  test("the host is added when given", () => {
    assert.equal(shareLine(done, "example.test"), "MEME GRID 64/64 · 92 rolls · score 1240 · example.test");
  });

  test("one roll is singular", () => {
    assert.equal(shareLine({ ...done, rolls_used: 1, cells_completed: 1 }), "MEME GRID 1/64 · 1 roll · score 1240");
  });

  test("the paste is exactly one line of text and then the grid", () => {
    const lines = shareText(done, "example.test").split("\n");
    assert.equal(lines.length, 9);
    assert.ok(lines[0].startsWith("MEME GRID"));
    assert.equal(lines[1], "🟩🟩🟩🟩🟩🟩🟩🟩");
  });

  test("the text is built from numbers, the game's name and the host only, whatever the board", () => {
    const types: CellType[] = ["normal", "double_score", "extra_turn", "wild", "rug_pull", "pepe_bonus", "otter", "diamond", "moon"];
    const boards = [
      done,
      { grid: board(() => cell(null, false)), score: 0, rolls_used: 0, cells_completed: 0 },
      { grid: board((r, c) => cell(types[(r * 8 + c) % types.length], true)), score: -45, rolls_used: 128, cells_completed: 64 },
      { grid: board((r, c) => cell(types[c % types.length], (r + c) % 2 === 0)), score: 99999, rolls_used: 1, cells_completed: 32 },
    ];
    for (const b of boards) {
      const [line, ...grid] = shareText(b, "example.test").split("\n");
      // The line, with its numbers and the host taken out, is exactly these words.
      assert.equal(
        line.replace("example.test", "HOST").replace(/-?\d+/g, "N"),
        `MEME GRID N/N · N ${b.rolls_used === 1 ? "roll" : "rolls"} · score N · HOST`,
      );
      // The grid is eight rows of eight emoji and no words at all.
      assert.equal(grid.length, 8);
      for (const row of grid) {
        assert.equal(Array.from(row).length, 8);
        assert.ok(!/[A-Za-z0-9$]/.test(row), row);
      }
    }
  });
});
