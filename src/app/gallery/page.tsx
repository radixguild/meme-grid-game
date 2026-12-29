"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import { API_URL } from "@/lib/constants";
import { useWallet } from "@/hooks/useWallet";
import type { NftDef } from "@/lib/types";
import { cn } from "@/lib/utils";
import { apiFetch } from "@/lib/api";
import { mintState, type UnlockedNft } from "@/lib/mint";

const RARITY: Record<string, { label: string; text: string; border: string; tint: string; glow: string }> = {
  common: { label: "Common", text: "text-gray-300", border: "border-gray-600/50", tint: "bg-gray-500/10", glow: "" },
  uncommon: { label: "Uncommon", text: "text-green-400", border: "border-green-600/50", tint: "bg-green-500/10", glow: "" },
  rare: { label: "Rare", text: "text-blue-400", border: "border-blue-600/50", tint: "bg-blue-500/10", glow: "shadow-blue-500/20" },
  epic: { label: "Epic", text: "text-purple-400", border: "border-purple-600/50", tint: "bg-purple-500/12", glow: "shadow-purple-500/20" },
  legendary: { label: "Legendary", text: "text-yellow-400", border: "border-yellow-600/50", tint: "bg-yellow-500/12", glow: "shadow-yellow-500/25" },
  mythic: { label: "Mythic", text: "text-red-400", border: "border-red-600/50", tint: "bg-red-500/12", glow: "shadow-red-500/25" },
};
const RARITY_ORDER = ["common", "uncommon", "rare", "epic", "legendary", "mythic"];

export default function GalleryPage() {
  const { account, isGuest } = useWallet();
  const [catalog, setCatalog] = useState<NftDef[]>([]);
  const [mine, setMine] = useState<UnlockedNft[]>([]);
  // "Mint to my wallet": the key being asked for, and what the server answered.
  const [asking, setAsking] = useState<string | null>(null);
  const [mintNote, setMintNote] = useState<{ key: string; text: string; ok: boolean } | null>(null);
  const [filter, setFilter] = useState<string>("all");

  useEffect(() => {
    apiFetch(`${API_URL}/nfts/catalog`)
      .then((r) => r.json())
      .then((data) => data.ok && setCatalog(data.catalog))
      .catch(() => {});
  }, []);

  const loadMine = useCallback(() => {
    if (!account) return;
    apiFetch(`${API_URL}/nfts/${account}`)
      .then((r) => r.json())
      .then((data) => {
        if (data.ok) setMine(data.nfts);
      })
      .catch(() => {});
  }, [account]);

  useEffect(() => {
    setMine([]);
    setMintNote(null);
    loadMine();
  }, [account, loadMine]);

  const unlocked = useMemo(() => new Set(mine.map((n) => n.nft_key)), [mine]);
  const mineByKey = useMemo(() => new Map(mine.map((n) => [n.nft_key, n])), [mine]);

  // Nothing is minted unless the player presses this. The server checks the
  // wallet session, that the award is unlocked and that it is a mintable kind;
  // the page only shows what it answered.
  const askMint = async (key: string) => {
    if (!account || asking) return;
    setAsking(key);
    setMintNote(null);
    try {
      const res = await apiFetch(`${API_URL}/nfts/${account}/mint`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ nft_key: key }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.ok) {
        setMintNote({
          key,
          ok: true,
          text: data.status === "minted"
            ? "Already in your wallet."
            : `Queued. Mints are sent in order${typeof data.daily_cap === "number" ? `, up to ${data.daily_cap} a day across all players` : ""}, so it may not arrive today.`,
        });
        loadMine();
      } else if (res.status === 401) {
        setMintNote({ key, ok: false, text: "Your wallet sign-in is missing or has expired. Disconnect, connect your wallet again, then try once more." });
      } else {
        setMintNote({ key, ok: false, text: data.error ?? "Couldn't queue the mint." });
      }
    } catch {
      setMintNote({ key, ok: false, text: "Couldn't reach the game server." });
    }
    setAsking(null);
  };

  const filtered = filter === "all" ? catalog : catalog.filter((n) => n.rarity === filter);
  const ownedCount = useMemo(() => catalog.filter((n) => unlocked.has(n.key)).length, [catalog, unlocked]);

  // Progress is measured against what a player can actually earn, not the full
  // catalog — 10 of the 23 listed NFTs have unlock conditions that are not
  // implemented, so counting them would cap everyone below 100% forever.
  // `obtainable === undefined` means an older server that doesn't send the flag;
  // treat those as obtainable so a lagging API degrades to the old behaviour.
  const obtainable = useMemo(() => catalog.filter((n) => n.obtainable !== false), [catalog]);
  const lockedForNow = catalog.length - obtainable.length;
  const pct = obtainable.length ? Math.round((ownedCount / obtainable.length) * 100) : 0;

  return (
    <div className="max-w-4xl mx-auto">
      <div className="mb-5">
        <h1 className="text-2xl font-bold neon-glow">NFT Gallery</h1>
        <p className="text-sm text-gray-400 mt-1">
          Earn awards by playing{obtainable.length ? ` — ${obtainable.length} to collect` : ""}.
        </p>
        <p className="text-xs text-gray-500 mt-1">
          Awards are records in the game. Two of them, First Grid and Grid Master, can also be
          minted to your wallet as a collectible, and only when you ask.
        </p>
        {lockedForNow > 0 && (
          <p className="text-xs text-gray-500 mt-1">
            {lockedForNow} more are designed but not yet earnable — they are shown greyed out below.
          </p>
        )}
      </div>

      {/* Collection progress */}
      <div className="mb-6 rounded-xl border border-gray-700/40 bg-[var(--bg-card)] p-4">
        <div className="mb-2 flex items-center justify-between text-sm">
          <span className="font-medium text-gray-300">Your collection</span>
          <span className="font-bold text-green-400">
            {ownedCount} / {obtainable.length || "…"}
          </span>
        </div>
        <div className="h-2 w-full overflow-hidden rounded-full bg-gray-800">
          <div className="h-full rounded-full bg-gradient-to-r from-green-500 to-cyan-500 transition-all duration-500" style={{ width: `${pct}%` }} />
        </div>
        {!account && <p className="mt-2 text-[11px] text-gray-500">Play as a guest or connect a wallet to start earning.</p>}
      </div>

      {/* Rarity filter */}
      <div className="mb-6 flex flex-wrap gap-2">
        {["all", ...RARITY_ORDER].map((r) => (
          <button
            key={r}
            onClick={() => setFilter(r)}
            className={cn(
              "rounded border px-3 py-1 text-xs font-medium capitalize transition-colors",
              filter === r ? "border-green-500/30 bg-green-600/20 text-green-400" : "border-transparent text-gray-500 hover:text-gray-300",
            )}
          >
            {r}
          </button>
        ))}
      </div>

      {/* Collection wall */}
      <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4">
        {filtered.map((nft) => {
          const owned = unlocked.has(nft.key);
          const earnable = nft.obtainable !== false;
          const rar = RARITY[nft.rarity] ?? RARITY.common;
          return (
            <div
              key={nft.key}
              className={cn(
                "rounded-xl border bg-[var(--bg-card)] p-3 text-center transition-all",
                owned ? cn(rar.border, rar.glow && `shadow-md ${rar.glow}`) : "border-gray-800/80",
              )}
            >
              <div className={cn("relative mb-3 flex aspect-square w-full items-center justify-center rounded-lg", rar.tint)}>
                <span className={cn("text-5xl leading-none", !owned && "opacity-25 grayscale")}>{nft.emoji}</span>
                {!owned && <span className="absolute right-1.5 top-1.5 text-xs opacity-70">🔒</span>}
              </div>
              <div className={cn("mb-1 text-sm font-bold", !owned && "text-gray-400")}>{nft.name}</div>
              <div className={cn("mb-1 text-[10px] font-medium uppercase tracking-wider", rar.text, !owned && "opacity-70")}>{rar.label}</div>
              <p className="text-[10px] leading-snug text-gray-500">{nft.description}</p>
              {/* Never label an unimplemented NFT merely "Locked" — that reads as
                  "keep playing and you'll get it", which is not true today. */}
              <div
                className={cn(
                  "mt-2 text-[10px] font-medium",
                  owned ? "text-green-400" : earnable ? "text-gray-400" : "text-yellow-600/80",
                )}
              >
                {owned ? "✓ Collected" : earnable ? "Locked" : "Not yet earnable"}
              </div>
              <MintControl
                state={owned && mineByKey.has(nft.key) ? mintState(mineByKey.get(nft.key)!) : nft.wallet_collectible ? "locked" : "app_only"}
                isGuest={isGuest}
                busy={asking === nft.key}
                note={mintNote?.key === nft.key ? mintNote : null}
                onAsk={() => { void askMint(nft.key); }}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}

function MintControl({ state, isGuest, busy, note, onAsk }: {
  state: "app_only" | "locked" | "minted" | "queued" | "can_ask" | "failed";
  isGuest: boolean;
  busy: boolean;
  note: { text: string; ok: boolean } | null;
  onAsk: () => void;
}) {
  if (state === "app_only") return null;
  return (
    <div className="mt-2 border-t border-gray-800/60 pt-2 text-[10px] leading-snug">
      {state === "locked" && <span className="text-gray-500">Can be minted to a wallet once collected.</span>}
      {state === "minted" && <span className="text-green-400">✓ In your wallet</span>}
      {state === "queued" && <span className="text-cyan-400">Mint queued</span>}
      {state === "failed" && !isGuest && (
        <p className="mb-1 text-amber-400">The last try to mint this did not go through.</p>
      )}
      {(state === "can_ask" || state === "failed") && (
        isGuest ? (
          <span className="text-gray-500">Connect a wallet to mint this. Guest awards stay in the game.</span>
        ) : (
          <button
            onClick={onAsk}
            disabled={busy}
            className="w-full rounded border border-purple-500/40 bg-purple-600/20 px-2 py-1.5 text-[11px] font-medium text-purple-200 hover:bg-purple-600/30 disabled:opacity-50"
          >
            {busy ? "Asking…" : state === "failed" ? "Ask again" : "Mint to my wallet"}
          </button>
        )
      )}
      {note && (
        <p role="status" className={cn("mt-1", note.ok ? "text-cyan-300" : "text-amber-400")}>{note.text}</p>
      )}
    </div>
  );
}
