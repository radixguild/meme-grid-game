"use client";
import { useEffect, useState } from "react";
import { API_URL } from "@/lib/constants";
import { DICE_FACES, DICE_ODDS } from "@/lib/game-config";
import { apiFetch } from "@/lib/api";

interface GiftRow {
  token: string;
  boards: number;
  amount: number;
}

type GiftTable =
  | { state: "loading" }
  | { state: "failed" }
  | { state: "ready"; enabled: boolean; rows: GiftRow[] };

/**
 * The dice chances and the coin gift rule, stated as numbers.
 *
 * The dice table is a copy of the server's (pinned by a test). The gift table
 * is read from GET /api/vault/config, which returns the list the game applies
 * and whether any of each coin is left, so this shows the rule in force, only
 * for a coin that can still be given, and nothing is typed here by hand.
 *
 * Wording: a gift is described as a fixed amount for a finished-board count.
 * Nothing here says a gift is "won", and nothing promises that a coin has value.
 */
export default function RulesInNumbers() {
  const [gifts, setGifts] = useState<GiftTable>({ state: "loading" });

  useEffect(() => {
    let live = true;
    apiFetch(`${API_URL}/vault/config`)
      .then((r) => r.json())
      .then((data) => {
        if (!live) return;
        if (!data?.ok || !Array.isArray(data.configs)) {
          setGifts({ state: "failed" });
          return;
        }
        const rows: GiftRow[] = [];
        for (const c of data.configs) {
          // `funded` is false when none of the coin is left: the game gives nothing
          // for it, so its rows are not shown.
          if (c?.trigger_type !== "milestone" || c.funded !== true || !Array.isArray(c.milestones)) continue;
          for (const m of c.milestones) {
            if (typeof m?.boards === "number" && typeof m?.amount === "number") {
              rows.push({ token: String(c.token_name), boards: m.boards, amount: m.amount });
            }
          }
        }
        rows.sort((a, b) => a.boards - b.boards || a.token.localeCompare(b.token));
        setGifts({ state: "ready", enabled: data.rewards_enabled !== false, rows });
      })
      .catch(() => live && setGifts({ state: "failed" }));
    return () => { live = false; };
  }, []);

  return (
    <div className="space-y-5 text-sm text-gray-300">
      <div>
        <h3 className="mb-2 text-sm font-bold text-gray-100">The dice</h3>
        <div className="grid grid-cols-3 gap-2 sm:grid-cols-6">
          {DICE_ODDS.map((d) => (
            <div key={d.value} className="rounded-lg border border-gray-800/50 bg-gray-900/50 p-2 text-center">
              <div className="text-2xl leading-none">{DICE_FACES[d.value - 1]}</div>
              <div className="mt-1 text-xs font-bold text-gray-100">{d.chance} in 100</div>
              <div className="text-[10px] text-gray-500">{d.bonusXp > 0 ? `+${d.bonusXp} bonus XP` : "no bonus XP"}</div>
            </div>
          ))}
        </div>
        <p className="mt-2 text-xs text-gray-400">
          The face only adds bonus XP. It does not decide which square is hit, whether the roll counts,
          or any coin gift.
        </p>
      </div>

      <div>
        <h3 className="mb-2 text-sm font-bold text-gray-100">What a roll does</h3>
        <ul className="list-disc space-y-1 pl-5 text-xs text-gray-400">
          <li>Every roll adds one hit to one unfinished square, picked at random by the server.</li>
          <li>A square needs 1 hit (4 squares in 10) or 2 hits (6 in 10), so a board takes at most 128 hits.</li>
          <li>A Magnet power-up aims its next rolls at squares that are already part done.</li>
          <li>Every board has exactly one otter square.</li>
        </ul>
      </div>

      <div>
        <h3 className="mb-2 text-sm font-bold text-gray-100">Coin gifts are fixed, not drawn</h3>
        <p className="text-xs text-gray-400">
          A coin gift depends on one thing: how many boards a wallet has finished. No dice face, square
          type, score or leaderboard place changes it, and nothing is drawn at random.
        </p>

        <div className="mt-2">
          {gifts.state === "loading" && <p className="text-xs text-gray-500">Loading the gift table…</p>}
          {gifts.state === "failed" && (
            <p className="text-xs text-amber-400">Couldn&apos;t load the gift table from the game server.</p>
          )}
          {gifts.state === "ready" && !gifts.enabled && (
            <p className="text-xs text-gray-400">Coin gifts are switched off right now.</p>
          )}
          {gifts.state === "ready" && gifts.enabled && gifts.rows.length === 0 && (
            <p className="text-xs text-gray-400">No coin gift is loaded right now.</p>
          )}
          {gifts.state === "ready" && gifts.enabled && gifts.rows.length > 0 && (
            <table className="w-full text-left text-xs">
              <thead className="text-[10px] uppercase tracking-wider text-gray-500">
                <tr>
                  <th className="py-1 pr-2 font-medium">Finished board number</th>
                  <th className="py-1 pr-2 font-medium">Coin</th>
                  <th className="py-1 text-right font-medium">Amount</th>
                </tr>
              </thead>
              <tbody>
                {gifts.rows.map((g) => (
                  <tr key={`${g.token}-${g.boards}`} className="border-t border-gray-800/60">
                    <td className="py-1 pr-2">{g.boards.toLocaleString()}</td>
                    <td className="py-1 pr-2">{g.token}</td>
                    <td className="py-1 text-right">{g.amount.toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-gray-400">
          <li>A gift is the listed amount, or what is left of that coin if less is left.</li>
          <li>A gift needs a wallet. Guest play gets none.</li>
          <li>Gifts are sent by hand by the operator, so they do not arrive at once.</li>
          <li>These are community meme coins. They may have no value, and nothing here promises any.</li>
        </ul>
      </div>
    </div>
  );
}
