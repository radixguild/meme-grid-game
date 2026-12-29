import { Router } from "express";
import { validateAddress, isOnChainAddress } from "../middleware/validate";
import { requireAuth } from "../middleware/require-auth";
import { getPlayerNfts, getPlayerAchievements } from "../db/queries/achievements";
import { NFT_CATALOG, OBTAINABLE_NFT_COUNT, WALLET_COLLECTIBLE_KEYS, isObtainable, isWalletCollectible } from "../game/nfts";
import { requestWalletMint } from "../services/nft-minter";
import { getMintDailyCap } from "../services/mint-cap";

const router = Router();

// GET /api/nfts/catalog — full NFT catalog
//
// Every entry carries `obtainable`, which is false for the NFTs whose unlock
// conditions are not implemented yet. Clients must show the obtainable count,
// not `catalog.length`, or they advertise NFTs no player can earn.
// `wallet_collectible` is true only for the kinds that can be minted to a
// wallet, on request; every other entry is an app record.
router.get("/nfts/catalog", (_req, res) => {
  res.json({
    ok: true,
    catalog: NFT_CATALOG.map((nft) => ({
      ...nft,
      obtainable: isObtainable(nft),
      wallet_collectible: isWalletCollectible(nft.key),
    })),
    wallet_collectible_keys: WALLET_COLLECTIBLE_KEYS,
    obtainable_count: OBTAINABLE_NFT_COUNT,
    total_count: NFT_CATALOG.length,
  });
});

// GET /api/nfts/:address — player's unlocked NFTs
router.get("/nfts/:address", validateAddress, (req, res) => {
  const { address } = req.params;
  const nfts = (getPlayerNfts(address) as Array<{ nft_key: string }>).map((nft) => ({
    ...nft,
    wallet_collectible: isWalletCollectible(nft.nft_key),
  }));
  res.json({ ok: true, nfts });
});

// POST /api/nfts/:address/mint — "Mint to my wallet". Body: { nft_key }.
// Queues one unlocked wallet collectible for the signed-in wallet. Nothing is
// minted unless the player calls this. A guest is refused before the session
// check so the answer says why. mode "required": a wallet address with no
// valid session is a 401 whatever ROLA_AUTH_MODE says.
router.post(
  "/nfts/:address/mint",
  validateAddress,
  (req, res, next) => {
    if (!isOnChainAddress(String(req.params.address))) {
      res.status(400).json({ ok: false, code: "no_wallet", error: "Sign in with a wallet to mint a collectible." });
      return;
    }
    next();
  },
  requireAuth({ mode: "required" }),
  (req, res) => {
    const address = String(req.params.address);
    const nftKey = req.body?.nft_key;
    if (typeof nftKey !== "string") {
      res.status(400).json({ ok: false, error: "nft_key required" });
      return;
    }
    const result = requestWalletMint(address, nftKey);
    if (!result.ok) {
      const status = result.code === "asked_today" ? 429 : result.code === "not_unlocked" ? 409 : 400;
      res.status(status).json(result);
      return;
    }
    res.json({ ...result, daily_cap: getMintDailyCap().limit });
  }
);

// GET /api/achievements/:address — player achievements
router.get("/achievements/:address", validateAddress, (req, res) => {
  const { address } = req.params;
  const achievements = getPlayerAchievements(address);
  res.json({ ok: true, achievements });
});

export default router;
