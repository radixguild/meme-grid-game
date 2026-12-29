"use client";
import { useEffect, useRef } from "react";
import type { Cell } from "@/lib/types";
import { GRID_SIZE } from "@/lib/constants";
import { BOARD_PICTURE } from "@/lib/game-config";
import { TREATS, quarterStatus, treatLine } from "@/lib/board-progress";
import { cn } from "@/lib/utils";
import GameCell from "./GameCell";

interface GameBoardProps {
  grid: Cell[][];
  lastHitRow?: number;
  lastHitCol?: number;
  wildMode: boolean;
  xRayActive?: boolean;
  onWildClick?: (row: number, col: number) => void;
}

export default function GameBoard({ grid, lastHitRow, lastHitCol, wildMode, xRayActive, onWildClick }: GameBoardProps) {
  const gridRef = useRef<HTMLDivElement>(null);

  // Entering wild mode is the one action that turns the 64 cells into operable
  // controls. The grid sits EARLIER in DOM order than the Wild Card button that
  // enables it, so a keyboard user had to Shift+Tab backwards past the dice and
  // the roll result to reach the controls they had just switched on, with no cue
  // that this was needed. Move focus to the first targetable cell instead.
  useEffect(() => {
    if (!wildMode) return;
    const first = gridRef.current?.querySelector<HTMLButtonElement>("button:not([disabled])");
    first?.focus();
  }, [wildMode]);

  const completedCells = grid.flat().filter((c) => c.completed).length;
  const totalCells = GRID_SIZE * GRID_SIZE;
  const boardDone = completedCells === totalCells;
  const quarters = quarterStatus(completedCells);

  return (
    // p-1.5 below sm: 8 columns cannot reach the 44px tap-target minimum on a
    // 375px screen no matter what (8x44 plus gaps overflows the viewport), but
    // the card padding and gaps were spending 66px of the 343px available and
    // leaving ~35px cells. Trimming both to phone sizes buys back ~5px per cell,
    // which matters most in wild-card mode, where all 64 become real tap targets.
    <div className="neon-border rounded-xl p-1.5 sm:p-3 bg-[var(--bg-card)] max-w-[640px] mx-auto">
      {/* The four quarters: sixteen squares each, filled in the order squares
          are finished. The ticks are the treats (a power-up from the server at
          8, 16, 24, 32, 48 and 56 squares). */}
      <div className="mb-2">
        <ol className="flex gap-1" aria-label="Board progress in four quarters">
          {quarters.map((q, i) => {
            const from = i * q.size;
            return (
              <li key={q.name} className="min-w-0 flex-1" aria-label={`${q.name}: ${q.done} of ${q.size} squares`}>
                <div className="relative h-1.5 overflow-hidden rounded-full bg-gray-800">
                  <div
                    className={cn("h-full rounded-full transition-all duration-500", q.complete ? "bg-green-400" : "bg-gradient-to-r from-green-500 to-cyan-400")}
                    style={{ width: `${(q.done / q.size) * 100}%` }}
                  />
                  {TREATS.filter((t) => t.at > from && t.at <= from + q.size).map((t) => (
                    <span
                      key={t.at}
                      className={cn("absolute top-0 h-full w-0.5", completedCells >= t.at ? "bg-gray-900/70" : "bg-yellow-400")}
                      style={{ left: `calc(${((t.at - from) / q.size) * 100}% - 2px)` }}
                    />
                  ))}
                </div>
                <div className={cn("mt-0.5 truncate text-[9px] sm:text-[10px]", q.complete ? "text-green-400" : q.current ? "text-gray-200" : "text-gray-500")}>
                  {q.complete ? "✓ " : ""}{q.name}
                </div>
              </li>
            );
          })}
        </ol>
        <div className="mt-1 flex items-center justify-between gap-2 text-[10px] sm:text-xs">
          <span className="min-w-0 truncate text-yellow-300/90">{treatLine(completedCells)}</span>
          <span className="shrink-0 text-gray-500">{completedCells}/{totalCells}</span>
        </div>
      </div>

      {/* Grid. `board-tilt` leans the board back a few degrees (CSS only, off
          for people who ask for reduced motion). */}
      <div className="board-stage">
        <div
          ref={gridRef}
          role={wildMode ? "group" : undefined}
          aria-label={wildMode ? "Choose a cell to complete with your wild card" : undefined}
          className="board-tilt grid gap-1 sm:gap-1.5"
          style={{ gridTemplateColumns: `repeat(${GRID_SIZE}, minmax(0, 72px))` }}
        >
          {grid.map((row, r) =>
            row.map((cell, c) => (
              <GameCell
                key={`${r}-${c}`}
                cell={cell}
                row={r}
                col={c}
                isLastHit={r === lastHitRow && c === lastHitCol}
                wildMode={wildMode}
                xRayActive={xRayActive}
                onWildClick={onWildClick}
                picture={BOARD_PICTURE.src}
                showMark={!boardDone}
              />
            ))
          )}
        </div>
      </div>

      {/* The picture in the repository is a stand-in. Say so on the board, so
          nobody takes it for the art. */}
      {BOARD_PICTURE.placeholder && (
        <p className="mt-2 text-center text-[10px] text-gray-500">
          Finished squares uncover a picture. This one is a placeholder, not final art.
        </p>
      )}
    </div>
  );
}
