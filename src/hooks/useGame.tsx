"use client";
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { API_URL } from "@/lib/constants";
import { useWallet } from "./useWallet";
import type { Player, Board, RollOutcome, PlayStep, PlayReport } from "@/lib/types";
import { apiFetch } from "@/lib/api";
import { applyPlayStep, replayStepMs } from "@/lib/play-replay";

interface GameState {
  player: Player | null;
  board: Board | null;
  loading: boolean;
  rolling: boolean;
  lastOutcome: RollOutcome | null;
  achievements: any[];
  error: string | null;
  toast: string | null;
  refresh: () => Promise<void>;
  clearError: () => void;
  clearAchievements: () => void;
  newBoard: (opts?: { daily?: boolean }) => Promise<void>;
  roll: () => Promise<void>;
  useWild: (row: number, col: number) => Promise<void>;
  abandonBoard: () => Promise<void>;
  clearToast: () => void;
  /** "Play my rolls": spend the player's rolls on the board in one server call. */
  playMyRolls: () => Promise<void>;
  /** True from the tap until the replay of the batch has finished. */
  playing: boolean;
  /** The square the replay is on, so the board can highlight it. */
  playCursor: { row: number; col: number } | null;
  /** The end summary of the last batch, until dismissed. */
  playReport: PlayReport | null;
  clearPlayReport: () => void;
  /** Jump the replay to its end. The rolls are already played; this only skips the show. */
  skipPlay: () => void;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

const GameContext = createContext<GameState>({
  player: null,
  board: null,
  loading: false,
  rolling: false,
  lastOutcome: null,
  achievements: [],
  error: null,
  toast: null,
  refresh: async () => {},
  newBoard: async () => {},
  roll: async () => {},
  useWild: async (_row: number, _col: number) => {},
  abandonBoard: async () => {},
  clearToast: () => {},
  clearError: () => {},
  clearAchievements: () => {},
  playMyRolls: async () => {},
  playing: false,
  playCursor: null,
  playReport: null,
  clearPlayReport: () => {},
  skipPlay: () => {},
});

export function useGame() {
  return useContext(GameContext);
}

export function GameProvider({ children }: { children: ReactNode }) {
  const { account, disconnectGuest } = useWallet();
  const [player, setPlayer] = useState<Player | null>(null);
  const [board, setBoard] = useState<Board | null>(null);
  const [loading, setLoading] = useState(false);
  const [rolling, setRolling] = useState(false);
  const [lastOutcome, setLastOutcome] = useState<RollOutcome | null>(null);
  const [achievements, setAchievements] = useState<any[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const [playCursor, setPlayCursor] = useState<{ row: number; col: number } | null>(null);
  const [playReport, setPlayReport] = useState<PlayReport | null>(null);
  // The replay reads the board it started from and a skip flag without
  // re-creating the callback on every step it draws.
  const boardRef = useRef<Board | null>(null);
  const skipRef = useRef(false);
  const playRunRef = useRef(0);
  // True from the tap until the replay ends. A ref, so every action below reads
  // it at call time: while a batch is being replayed the page's board is behind
  // the server's, and a roll, wild card, new board, abandon or refresh made from
  // that stale picture would leave the two out of step.
  const playingRef = useRef(false);
  useEffect(() => { boardRef.current = board; }, [board]);

  const clearPlayReport = useCallback(() => setPlayReport(null), []);
  const skipPlay = useCallback(() => { skipRef.current = true; }, []);

  const clearToast = useCallback(() => setToast(null), []);
  const clearError = useCallback(() => setError(null), []);
  const clearAchievements = useCallback(() => setAchievements([]), []);

  // Read the player and board from the server. `keepError` leaves a message
  // already on screen in place (used after a failed action, to resync).
  const load = useCallback(async (keepError = false) => {
    if (!account) return;
    setLoading(true);
    try {
      const res = await apiFetch(`${API_URL}/game/${account}`);
      const data = await res.json();
      if (data.ok) {
        setPlayer(data.player);
        setBoard(data.board);
        if (!keepError) setError(null);
      } else if (data.code === "guest_id_invalid") {
        // The stored guest id is not one this server issued — a self-minted
        // leftover, or one signed under a rotated key. Drop it so the UI falls
        // back to the "Play Free (Guest)" screen and a fresh id can be issued;
        // keeping it would loop this error on every refresh with no way out.
        setError(null);
        disconnectGuest();
      } else {
        setError(data.error);
      }
    } catch (err) {
      setError("Failed to connect to game server");
    }
    setLoading(false);
  }, [account, disconnectGuest]);

  // Not during a replay: it ends by drawing the server's own board and player.
  const refresh = useCallback(async () => {
    if (playingRef.current) return;
    await load();
  }, [load]);

  const newBoard = useCallback(async (opts?: { daily?: boolean }) => {
    if (!account || playingRef.current) return;
    setPlayReport(null);
    setLoading(true);
    try {
      const res = await apiFetch(`${API_URL}/game/${account}/board/new`, {
        method: "POST",
        ...(opts?.daily
          ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ daily: true }) }
          : {}),
      });
      const data = await res.json();
      if (data.ok) {
        setBoard(data.board);
        setPlayer(data.player);
        setLastOutcome(null);
        setToast(data.message);
        setError(null);
      } else {
        setError(data.error ?? "Couldn't start a board.");
      }
    } catch {
      setError("Failed to create board");
    }
    setLoading(false);
  }, [account]);

  const roll = useCallback(async () => {
    if (!account || rolling || playingRef.current) return;
    setPlayReport(null);
    setRolling(true);
    try {
      const res = await apiFetch(`${API_URL}/game/${account}/board/roll`, { method: "POST" });
      const data = await res.json();
      if (data.ok) {
        setLastOutcome(data.outcome);
        setBoard(data.board);
        setPlayer(data.player);
        // Build toast with reward drops
        let msg = data.outcome.message;
        if (data.reward_drops?.length) {
          const dropTexts = data.reward_drops.map((d: any) => `+${d.amount} ${d.token_name}`);
          msg += ` | ${dropTexts.join(", ")}`;
        }
        setToast(msg);
        setError(null);
        if (data.achievements?.length) {
          setAchievements(data.achievements);
        }
      } else {
        setError(data.error ?? "Roll failed.");
      }
    } catch {
      setError("Roll failed");
    }
    setRolling(false);
  }, [account, rolling]);

  const useWild = useCallback(async (row: number, col: number) => {
    if (!account || playingRef.current) return;
    setPlayReport(null);
    setRolling(true);
    try {
      const res = await apiFetch(`${API_URL}/game/${account}/board/wild`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ row, col }),
      });
      const data = await res.json();
      if (data.ok) {
        setLastOutcome(data.outcome);
        setBoard(data.board);
        setPlayer(data.player);
        setToast(data.outcome.message);
        setError(null);
      } else {
        setError(data.error ?? "Wild card failed.");
      }
    } catch {
      setError("Wild card failed");
    }
    setRolling(false);
  }, [account]);

  const playMyRolls = useCallback(async () => {
    if (!account || rolling || playingRef.current) return;
    const run = ++playRunRef.current;
    skipRef.current = false;
    playingRef.current = true;
    let failed = false;
    setPlaying(true);
    setRolling(true);
    setPlayReport(null);
    try {
      // One call, one transaction on the server: ninety single roll calls would
      // trip the per-IP limit (60 POST a minute).
      const res = await apiFetch(`${API_URL}/game/${account}/board/play`, { method: "POST" });
      const data = await res.json();
      if (data.ok) {
        const steps: PlayStep[] = Array.isArray(data.steps) ? data.steps : [];
        setLastOutcome(null);
        setToast(null);
        setError(null);

        // The rolls are already played. What follows is only the show: redraw
        // the board one step at a time from where it stood.
        let shown = boardRef.current;
        const reducedMotion = prefersReducedMotion();
        if (shown && steps.length > 0 && !reducedMotion) {
          const stepMs = replayStepMs(steps.length);
          for (const step of steps) {
            // A hidden tab slows timers to a crawl; nobody is watching, so end the show.
            if (skipRef.current || playRunRef.current !== run || document.hidden) break;
            shown = applyPlayStep(shown, step);
            setBoard(shown);
            setPlayCursor({ row: step.row, col: step.col });
            await sleep(stepMs);
          }
        }
        if (playRunRef.current === run) {
          setBoard(data.board);
          setPlayer(data.player);
          setPlayCursor(null);
          setPlayReport({
            at: Date.now(),
            quiet: reducedMotion || skipRef.current,
            summary: data.summary,
            power_ups: Array.isArray(data.power_up_drops) ? data.power_up_drops.length : 0,
            reward_drops: Array.isArray(data.reward_drops) ? data.reward_drops : [],
            leveled_up: data.leveled_up ?? null,
            otter: steps.some((s) => s.completed && s.type === "otter"),
          });
          if (data.achievements?.length) setAchievements(data.achievements);
        }
      } else {
        failed = true;
        setError(data.error ?? "Couldn't play your rolls.");
      }
    } catch {
      // The reply may have been lost after the server played the rolls.
      failed = true;
      setError("Couldn't play your rolls. Your board has been re-read from the game server.");
    }
    if (playRunRef.current === run) {
      playingRef.current = false;
      setPlayCursor(null);
      setRolling(false);
      setPlaying(false);
      // Whatever went wrong, show what the server holds, and keep the message.
      if (failed) await load(true);
    }
  }, [account, rolling, load]);

  const abandonBoard = useCallback(async () => {
    if (!account || playingRef.current) return;
    setPlayReport(null);
    setLoading(true);
    try {
      const res = await apiFetch(`${API_URL}/game/${account}/board/abandon`, { method: "POST" });
      const data = await res.json();
      if (data.ok) {
        setBoard(null);
        setPlayer(data.player);
        setLastOutcome(null);
        setToast("Board abandoned.");
        setError(null);
      } else {
        // There was no `else` here. A refused abandon — the one exit a stuck
        // player has — returned 400 and rendered as nothing happening at all.
        setError(data.error ?? "Couldn't abandon the board.");
      }
    } catch {
      setError("Failed to abandon");
    }
    setLoading(false);
  }, [account]);

  useEffect(() => {
    // A replay belongs to the account that started it. Changing account ends
    // it, so it cannot draw one player's steps onto another player's board.
    playRunRef.current++;
    playingRef.current = false;
    if (account) load();
    else {
      setPlayer(null);
      setBoard(null);
    }
    setPlayCursor(null);
    setPlayReport(null);
    setPlaying(false);
    setRolling(false);
  }, [account, load]);

  return (
    <GameContext.Provider value={{
      player, board, loading, rolling, lastOutcome, achievements,
      error, toast, refresh, newBoard, roll, useWild, abandonBoard, clearToast,
      clearError, clearAchievements,
      playMyRolls, playing, playCursor, playReport, clearPlayReport, skipPlay,
    }}>
      {children}
    </GameContext.Provider>
  );
}
