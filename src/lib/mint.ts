// What the gallery shows for an unlocked award that can be minted to a wallet.
// The server decides everything; this only turns its fields into one word.

/** One row of GET /api/nfts/:address. */
export interface UnlockedNft {
  nft_key: string;
  /** True for the kinds that can be minted to a wallet, on request. */
  wallet_collectible?: boolean;
  /** 1 once the item exists on the ledger. */
  minted_on_chain?: number | boolean | null;
  /** The mint queue row's status, or null when the player has never asked. */
  mint_status?: string | null;
  mint_tx?: string | null;
}

/**
 * - "app_only": a record in the app; it cannot be minted.
 * - "minted": the item is in the wallet.
 * - "queued": the player asked and the mint is waiting or running.
 * - "can_ask": unlocked, mintable, and not asked for (or an earlier try gave up).
 */
export type MintState = "app_only" | "minted" | "queued" | "can_ask";

export function mintState(nft: UnlockedNft): MintState {
  if (!nft.wallet_collectible) return "app_only";
  if (nft.minted_on_chain || nft.mint_status === "minted") return "minted";
  if (nft.mint_status === "pending" || nft.mint_status === "minting") return "queued";
  // No row, "skipped" (never asked, or queued before mints went on request) or
  // "failed": asking is allowed, and the server answers what happened.
  return "can_ask";
}
