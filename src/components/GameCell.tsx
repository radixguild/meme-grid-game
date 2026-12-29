"use client";
import { useState, useEffect, type CSSProperties } from "react";
import type { Cell } from "@/lib/types";
import { CELL_CONFIG } from "@/lib/game-config";
import { GRID_SIZE } from "@/lib/constants";
import { cn } from "@/lib/utils";

interface GameCellProps {
  cell: Cell;
  row: number;
  col: number;
  isLastHit: boolean;
  wildMode: boolean;
  xRayActive?: boolean;
  onWildClick?: (row: number, col: number) => void;
  /** The board picture. A finished square flips over to show its part of it. */
  picture?: string;
  /** False on a finished board, so the whole picture shows with nothing on top. */
  showMark?: boolean;
}

/** This square's part of the board picture: one of GRID_SIZE x GRID_SIZE slices. */
function pictureSlice(picture: string, row: number, col: number): CSSProperties {
  const last = GRID_SIZE - 1;
  return {
    backgroundImage: `url(${picture})`,
    backgroundSize: `${GRID_SIZE * 100}% ${GRID_SIZE * 100}%`,
    backgroundPosition: `${(col / last) * 100}% ${(row / last) * 100}%`,
  };
}

export default function GameCell({ cell, row, col, isLastHit, wildMode, xRayActive, onWildClick, picture, showMark = true }: GameCellProps) {
  const [animating, setAnimating] = useState(false);
  const [justCompleted, setJustCompleted] = useState(false);
  const config = cell.type ? CELL_CONFIG[cell.type] : null;

  useEffect(() => {
    if (isLastHit) {
      setAnimating(true);
      if (cell.completed) setJustCompleted(true);
      const timer = setTimeout(() => { setAnimating(false); setJustCompleted(false); }, 600);
      return () => clearTimeout(timer);
    }
  }, [isLastHit, cell.hits, cell.completed]);

  const canTarget = wildMode && !cell.completed;
  const progress = cell.threshold != null && cell.threshold > 0 ? (cell.hits / cell.threshold) * 100 : 0;
  const frontBg = cell.hits > 0 ? "bg-gradient-to-br from-gray-800/40 to-gray-900/60" : "bg-[var(--bg-card)]";

  return (
    <button onClick={() => canTarget && onWildClick?.(row, col)} disabled={!canTarget} aria-label={
      cell.completed && config
        ? `Row ${row + 1} column ${col + 1}: ${config.label}, complete`
        : cell.hits > 0 && cell.threshold != null
          ? `Row ${row + 1} column ${col + 1}: ${cell.hits} of ${cell.threshold} hits`
          : `Row ${row + 1} column ${col + 1}: unrevealed`
    } className={cn(
      "tile relative aspect-square rounded-lg border transition-all duration-200 overflow-hidden",
      cell.completed ? `border-gray-600/30 ${config?.glowColor ?? ""} shadow-md` : "border-gray-700/30 hover:border-gray-600/50",
      justCompleted && "animate-cell-complete",
      animating && cell.type === "rug_pull" && cell.completed && "animate-rug-shake",
      // Wild mode turns all 64 cells into tap targets on a ~40px grid, so the
      // targetable state needs to be unmissable rather than a thin ring.
      canTarget && "ring-2 ring-purple-400 cursor-pointer hover:ring-purple-300", !canTarget && !cell.completed && "cursor-default",
    )}>
      {/* Two faces on one card. The front is the hidden square; finishing it
          flips the card over (CSS only, see .tile in globals.css) to the back,
          which is this square's part of the board picture. */}
      <span className={cn("tile-inner", cell.completed && "is-flipped", animating && !cell.completed && "animate-tile-tilt")}>
        <span className={cn("tile-face flex flex-col items-center justify-center gap-0.5", frontBg, canTarget && "bg-purple-500/15")} aria-hidden="true">
          {/* No per-tile label. The legend below the grid carries the naming — on a
              phone an 8px caption bar over a 40px tile only crowds the thing it is
              captioning. `aria-label` on the button keeps it announced. */}
          {!cell.completed && xRayActive && config && (config.image ? <span className="absolute inset-0 bg-cover bg-center opacity-40" style={{ backgroundImage: `url(${config.image})` }} /> : <><span className={cn("absolute inset-0 opacity-50", config.tint)} /><span className="relative text-2xl sm:text-3xl leading-none opacity-45">{config.emoji}</span></>)}
          {!cell.completed && !xRayActive && <>{cell.hits > 0 && cell.threshold != null ? <><span className="text-cyan-500/70 text-lg sm:text-xl leading-none">◐</span><span className="text-[9px] sm:text-[11px] text-cyan-400 leading-none font-medium">{cell.hits}/{cell.threshold}</span></> : <span className="text-gray-400 text-xl sm:text-2xl leading-none">?</span>}</>}
          {!cell.completed && cell.hits > 0 && cell.threshold != null && <span className="absolute bottom-0 left-0 right-0 bg-gradient-to-t from-cyan-500/15 to-transparent transition-all duration-500" style={{ height: `${progress}%` }} />}
        </span>

        <span className="tile-face tile-back flex items-center justify-center bg-gray-900" aria-hidden="true">
          {cell.completed && config && (
            picture ? (
              <>
                <span className="absolute inset-0" style={pictureSlice(picture, row, col)} />
                {/* What the square was, as a small mark, so the picture stays visible. */}
                {showMark && (
                  <span className="absolute bottom-0 right-0 rounded-tl-md bg-black/60 px-0.5 text-[10px] leading-tight sm:text-sm">{config.emoji}</span>
                )}
              </>
            ) : config.image ? (
              <span className="absolute inset-0 bg-cover bg-center" style={{ backgroundImage: `url(${config.image})` }} />
            ) : (
              <><span className={cn("absolute inset-0", config.tint)} /><span className="relative text-3xl sm:text-4xl leading-none">{config.emoji}</span></>
            )
          )}
          {justCompleted && <span className="absolute inset-0 bg-white/10 animate-pulse-glow" />}
        </span>
      </span>
    </button>
  );
}
