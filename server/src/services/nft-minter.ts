/**
 * NFT Minter — queues and processes on-chain NFT mints for the wallet collectibles.
 *
 * Flow: the player asks (requestWalletMint) → queue entry → worker picks up →
 * sign TX → mint to player wallet. An unlock by itself queues nothing, and only
 * the kinds in WALLET_COLLECTIBLE_KEYS (game/nfts.ts) can be queued or claimed.
 */

import { getDb } from "../db/connection";
import { signAndSubmit, waitForCommit, ACCOUNT, GATEWAY_URL } from "./signer";
import { isOnChainAddress } from "../middleware/validate";
import { getMintDailyCap, utcDay } from "./mint-cap";
import { getNetwork } from "../config/env";
import { WALLET_COLLECTIBLE_KEYS, isWalletCollectible } from "../game/nfts";

// These are set after deploy — loaded from deploy-state.json or env
const NFT_RESOURCE = process.env.NFT_RESOURCE || "";
const NFT_MINTER_BADGE = process.env.NFT_MINTER_BADGE || "";
const ICON_BASE_URL = process.env.NFT_ICON_BASE_URL || "https://memegrid.radixguild.com/nfts";

const MAX_ATTEMPTS = 3;

// ── Mint path: straight off the resource (today) or through the mint gate ──
//
// NFT_MINT_VIA_GATE switches the worker from minting straight off the resource
// with the raw minter badge (buildMintManifest) to calling the mint-gate
// component with the operator badge (buildGateMintManifest). The gate is
// scrypto/meme-mint-gate; the design note is docs/MINT-GATE.md.
//
// Turn it on only after the collection's minter rule names the gate
// (docs/MINT-GATE.md, rollout steps). Before that the gate cannot mint, and
// after it the raw badge cannot, so the flag has to match the on-chain rule.
//
// Values: unset, "", "0" or "false" = off; "1" or "true" = on; anything else
// (a typo such as "on" or "yes") = misconfigured, so the worker mints nothing
// rather than guessing which path was meant. When it is on but
// NFT_MINT_GATE_COMPONENT or NFT_MINT_OPERATOR_BADGE is missing, malformed or
// for another network, the worker also mints nothing (fails closed) rather
// than falling back to the raw badge. Read per call, like NFT_MINT_DAILY_CAP.

export type MintPath =
  | { mode: "resource" }
  | { mode: "gate"; gate: string; operatorBadge: string }
  | { mode: "misconfigured"; reason: string };

export function getMintPath(): MintPath {
  const flag = (process.env.NFT_MINT_VIA_GATE ?? "").trim().toLowerCase();
  if (flag === "" || flag === "0" || flag === "false") return { mode: "resource" };
  if (flag !== "1" && flag !== "true") {
    return { mode: "misconfigured", reason: "NFT_MINT_VIA_GATE is not one of 1, true, 0, false" };
  }

  // Bech32 HRP for this server's network, so a stokenet address on mainnet
  // (or the reverse) is refused here instead of failing every transaction.
  const net = getNetwork() === "mainnet" ? "rdx" : "tdx_2_";
  const gate = (process.env.NFT_MINT_GATE_COMPONENT ?? "").trim();
  const operatorBadge = (process.env.NFT_MINT_OPERATOR_BADGE ?? "").trim();
  if (!new RegExp(`^component_${net}1[a-z0-9]+$`).test(gate)) {
    return { mode: "misconfigured", reason: "NFT_MINT_VIA_GATE is on but NFT_MINT_GATE_COMPONENT is missing or not a component address on this network" };
  }
  if (!new RegExp(`^resource_${net}1[a-z0-9]+$`).test(operatorBadge)) {
    return { mode: "misconfigured", reason: "NFT_MINT_VIA_GATE is on but NFT_MINT_OPERATOR_BADGE is missing or not a resource address on this network" };
  }
  return { mode: "gate", gate, operatorBadge };
}

// ── Gate hold: do not submit while the gate would refuse ────────────────
//
// A refused gate mint is still a committed transaction: it costs a fee and,
// without this check, it would use one of the row's MAX_ATTEMPTS. So in gate
// mode the worker reads the gate's state from the Gateway before claiming a
// row, and holds (claims nothing, spends nothing) while the gate is paused or
// today's cap is used up. An unreadable state also holds: fail closed.

export type GateHold = { hold: false } | { hold: true; reason: string };

const DAY_MS = 86_400_000;

/**
 * Decide from the gate component's state, as the Gateway's
 * /state/entity/details returns it (programmatic SBOR JSON: a Tuple whose
 * `fields` carry `field_name`). Pure, so it is tested without a network.
 */
export function gateHoldFromState(state: unknown, now: Date): GateHold {
  const fields = (state as { fields?: unknown })?.fields;
  if (!Array.isArray(fields)) return { hold: true, reason: "gate state unreadable (no fields)" };
  const field = (name: string) =>
    (fields as Array<{ field_name?: string; value?: unknown }>).find((f) => f?.field_name === name)?.value;

  // Strict: the Gateway sends integers as decimal strings. Anything else
  // (including "" or null, which Number() would read as 0) is unreadable.
  const int = (v: unknown, signed = false) =>
    typeof v === "string" && (signed ? /^-?\d{1,15}$/ : /^\d{1,15}$/).test(v) ? Number(v) : NaN;
  const paused = field("paused");
  const dailyCap = int(field("daily_cap"));
  const day = int(field("day"), true);
  const mintedToday = int(field("minted_today"));
  if (typeof paused !== "boolean" || ![dailyCap, day, mintedToday].every(Number.isSafeInteger)) {
    return { hold: true, reason: "gate state unreadable (paused/daily_cap/day/minted_today)" };
  }
  if (paused) return { hold: true, reason: "gate is paused" };
  if (dailyCap === 0) return { hold: true, reason: "gate daily_cap is 0" };
  const today = Math.floor(now.getTime() / DAY_MS);
  if (day >= today && mintedToday >= dailyCap) {
    return { hold: true, reason: `gate daily cap reached (${mintedToday}/${dailyCap}) for UTC day ${day}` };
  }
  return { hold: false };
}

/**
 * Read the gate component's state, and the ledger time it was read at, from
 * the Gateway. Throws on any failure. The ledger time (the proposer round
 * timestamp) is what the gate's Clock reads, so the hold compares days on the
 * gate's clock, not this server's.
 */
export async function fetchGateState(gate: string): Promise<{ state: unknown; ledgerNow: Date }> {
  const res = await fetch(`${GATEWAY_URL}/state/entity/details`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ addresses: [gate] }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Gateway ${res.status}`);
  const data = (await res.json()) as {
    ledger_state?: { proposer_round_timestamp?: string };
    items?: Array<{ details?: { state?: unknown } }>;
  };
  const state = data.items?.[0]?.details?.state;
  if (state === undefined) throw new Error("no component state in Gateway response");
  const ledgerNow = new Date(data.ledger_state?.proposer_round_timestamp ?? "");
  if (Number.isNaN(ledgerNow.getTime())) throw new Error("no ledger time in Gateway response");
  return { state, ledgerNow };
}

/** Gate refusals that mean "try again later", not "this row is bad". */
const GATE_HOLD_REFUSALS = ["MintGate: paused", "MintGate: daily cap reached"];

/**
 * Classify a failed gate mint from its committed status (as JSON):
 *   "hold" — the gate is paused or capped: give the attempt back.
 *   "auth" — a role refused it (the gate's `operator`, or the collection's
 *            `minter` no longer naming the gate): every later row would fail
 *            the same way, so give the attempt back and stop minting until a
 *            restart with corrected config.
 *   null   — anything else: the row's own failure, uses its attempt.
 * Relies on the Gateway status carrying the engine's error text; if it does
 * not, everything is null and rows fail as before (safe, but no refund).
 */
export function classifyGateFailure(statusJson: string): "hold" | "auth" | null {
  if (GATE_HOLD_REFUSALS.some((r) => statusJson.includes(r))) return "hold";
  if (/AuthError|Unauthorized/.test(statusJson)) return "auth";
  return null;
}

/**
 * The text stored in nft_mint_queue.last_error (200 chars) for a failed mint.
 *
 * The Gateway's /transaction/status reply starts with `ledger_state`, so the
 * first 200 characters of the whole JSON rarely reach the engine's error. Use
 * the reply's `error_message` (top level, else the first known payload's) when
 * there is one, so a refusal such as "MintGate: local id already minted" is
 * kept; the mint-gate watcher (services/mint-gate-watch.ts) looks for that
 * text. Falls back to the whole JSON. The field names follow the Gateway's
 * documented schema and have not been checked against a real gate refusal.
 */
export function failureText(status: any, fullStatus: string): string {
  const msg = typeof status?.error_message === "string" && status.error_message
    ? status.error_message
    : status?.known_payloads?.find?.((p: any) => typeof p?.error_message === "string" && p.error_message)?.error_message;
  if (typeof msg !== "string") return fullStatus.slice(0, 200);
  const label = typeof status?.status === "string" ? `${status.status}: ` : "";
  // Keep the end: the engine's panic text sits at the end of a long error chain.
  const room = 200 - label.length;
  return label + (msg.length > room ? `…${msg.slice(-(room - 1))}` : msg);
}

/** Keys the gate accepts (scrypto/meme-mint-gate validate_key): 1-40 of a-z, 0-9, _. */
const GATE_KEY_RULE = /^[a-z0-9_]{1,40}$/;

/**
 * Escape a value for interpolation into a manifest string literal. Catalog
 * text is trusted today, but an unescaped quote would silently reshape the
 * manifest rather than fail loudly.
 */
function manifestString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, " ");
}

/**
 * Queue an NFT for minting. Returns the queue row id, or 0 when nothing was
 * queued: a guest address, or a kind that is not a wallet collectible.
 * Players reach this through requestWalletMint.
 */
export function queueNftMint(nftUnlockId: number, address: string, nftKey: string, nftName: string, rarity: string): number {
  // Guests have no wallet to deposit into — their address can't go into a
  // mint manifest, so queueing one only burns retries against a tx that can
  // never build.
  if (!isOnChainAddress(address)) return 0;
  // Every other achievement stays an app record and is never minted.
  if (!isWalletCollectible(nftKey)) return 0;

  const db = getDb();

  // Don't queue if already queued
  const existing = db.prepare(
    "SELECT id FROM nft_mint_queue WHERE nft_unlock_id = ?"
  ).get(nftUnlockId) as any;

  if (existing) return existing.id;

  const result = db.prepare(`
    INSERT INTO nft_mint_queue (nft_unlock_id, radix_address, nft_key, nft_name, rarity, requested_at)
    VALUES (?, ?, ?, ?, ?, strftime('%s','now'))
  `).run(nftUnlockId, address, nftKey, nftName, rarity);

  console.log(`[nft-minter] Queued mint: ${nftKey} for ${address.slice(0, 20)}...`);
  return result.lastInsertRowid as number;
}

export type MintRequestResult =
  /** `already` is true when this call changed nothing. */
  | { ok: true; status: "queued" | "minting" | "minted"; already: boolean }
  | { ok: false; code: "not_collectible" | "no_wallet" | "not_unlocked"; error: string }
  /** The mint used up its attempts and was already asked for again within the day. */
  | { ok: false; code: "asked_today"; error: string; retry_at: number };

/** A mint that used up its attempts can be asked for again once in this long. */
export const MINT_REASK_SECONDS = 24 * 60 * 60;

/**
 * "Mint to my wallet": queue one unlocked collectible for the player who asked.
 *
 * The caller proves the wallet (the route requires a signed-in session for the
 * address). This checks the rest: the kind is a wallet collectible, and this
 * player has unlocked it. Asking twice queues once. A row that was skipped, or
 * that used up its attempts, is put back to pending with its attempts reset,
 * because the player is asking again. Two limits keep one account whose mints
 * keep failing from taking the day's mints from everyone else: a row that used
 * up its attempts can be put back only once per MINT_REASK_SECONDS, and a row
 * put back goes to the end of the queue (claimNextMint takes the oldest
 * `created_at` first). The daily mint cap is applied later, by claimNextMint:
 * a queued mint over the cap waits for the next UTC day.
 */
export function requestWalletMint(address: string, nftKey: string): MintRequestResult {
  if (!isWalletCollectible(nftKey)) {
    return { ok: false, code: "not_collectible", error: "This achievement stays in the app; it is not minted to a wallet." };
  }
  if (!isOnChainAddress(address)) {
    return { ok: false, code: "no_wallet", error: "Sign in with a wallet to mint a collectible." };
  }

  const db = getDb();
  return db.transaction((): MintRequestResult => {
    const unlock = db
      .prepare("SELECT id, nft_name, rarity, minted_on_chain FROM nft_unlocks WHERE radix_address = ? AND nft_key = ?")
      .get(address, nftKey) as { id: number; nft_name: string; rarity: string; minted_on_chain: number } | undefined;
    if (!unlock) {
      return { ok: false, code: "not_unlocked", error: "You have not unlocked this collectible yet." };
    }
    if (unlock.minted_on_chain) return { ok: true, status: "minted", already: true };

    const row = db
      .prepare("SELECT id, status, attempts, requested_at FROM nft_mint_queue WHERE nft_unlock_id = ?")
      .get(unlock.id) as { id: number; status: string; attempts: number; requested_at: number | null } | undefined;
    if (!row) {
      queueNftMint(unlock.id, address, nftKey, unlock.nft_name, unlock.rarity);
      return { ok: true, status: "queued", already: false };
    }
    if (row.status === "minted") return { ok: true, status: "minted", already: true };
    if (row.status === "minting") return { ok: true, status: "minting", already: true };
    if (row.status === "pending" || (row.status === "failed" && row.attempts < MAX_ATTEMPTS)) {
      return { ok: true, status: "queued", already: true };
    }
    // 'skipped', or 'failed' with no attempts left.
    const now = Math.floor(Date.now() / 1000);
    if (row.status === "failed" && row.requested_at !== null && now - row.requested_at < MINT_REASK_SECONDS) {
      return {
        ok: false,
        code: "asked_today",
        error: "This mint did not go through. You can ask again a day after your last request.",
        retry_at: row.requested_at + MINT_REASK_SECONDS,
      };
    }
    db.prepare(
      "UPDATE nft_mint_queue SET status = 'pending', attempts = 0, last_error = NULL, requested_at = ?, created_at = ? WHERE id = ?"
    ).run(now, now, row.id);
    return { ok: true, status: "queued", already: false };
  })();
}

/**
 * On-chain NonFungibleLocalId for one unlock.
 *
 * Must be unique across the resource (a duplicate aborts the mint) and must
 * satisfy the blueprint's rule — 1-64 alphanumeric/underscore, else
 * NonFungibleLocalId::string panics and the whole transaction fails. The
 * unlock id supplies uniqueness; truncation keeps long keys inside 64.
 */
export function buildNftLocalId(nftKey: string, unlockId: number): string {
  const suffix = `_${unlockId}`;
  const safeKey = nftKey
    .replace(/[^a-zA-Z0-9_]/g, "_")
    .slice(0, 64 - suffix.length);
  return `${safeKey}${suffix}`;
}

/**
 * Build the manifest to mint an NFT and deposit it to the player.
 *
 * Mints straight off the resource rather than through MemeGridNfts::mint_nft,
 * because that component cannot mint: the resource's `minter` role demands a
 * proof of the minter/owner badge, and the component holds neither — it calls
 * mint_non_fungible from its own call frame, where our transaction's badge
 * proof isn't in scope, so every call through it aborts Unauthorized. (The
 * blueprint reserves its own address "for self-referencing auth" and then
 * never uses it — the intended `require(global_caller(...))` rule was never
 * wired, and fixing it means redeploying to a brand-new resource address.)
 *
 * Minting from the transaction root keeps the badge proof in scope, so the
 * existing, already-deployed collection works untouched. Verified against
 * mainnet with /transaction/preview.
 *
 * The data tuple's field order must track MemeGridNft exactly:
 *   (name, description, rarity, icon_url, game_key)
 */
export function buildMintManifest(
  playerAddress: string,
  nftId: string,
  nftKey: string,
  nftName: string,
  description: string,
  rarity: string,
): string {
  const iconUrl = `${ICON_BASE_URL}/${rarity}.svg`;

  return `
CALL_METHOD
  Address("${ACCOUNT}")
  "create_proof_of_amount"
  Address("${NFT_MINTER_BADGE}")
  Decimal("1");

MINT_NON_FUNGIBLE
  Address("${NFT_RESOURCE}")
  Map<NonFungibleLocalId, Tuple>(
    NonFungibleLocalId("<${nftId}>") => Tuple(Tuple(
      "${manifestString(nftName)}",
      "${manifestString(description)}",
      "${manifestString(rarity)}",
      "${manifestString(iconUrl)}",
      "${manifestString(nftKey)}"
    ))
  );

TAKE_ALL_FROM_WORKTOP
  Address("${NFT_RESOURCE}")
  Bucket("nft");

CALL_METHOD
  Address("${playerAddress}")
  "try_deposit_or_abort"
  Bucket("nft")
  None;
`.trim();
}

/**
 * Build the manifest that mints through the mint gate.
 *
 * The gate takes only the recipient, the achievement key and the unlock id.
 * It builds the local id itself as "<key>_<unlock_id>" (equal to
 * buildNftLocalId for every key the gate accepts) and takes the NFT's name,
 * description, rarity and icon from its own on-chain allowlist entry, so the
 * server's catalog text is not sent. The gate deposits the NFT into the
 * player's account.
 *
 * Throws on an input the gate would refuse, so a bad row fails before it
 * costs a transaction fee.
 */
export function buildGateMintManifest(
  gate: string,
  operatorBadge: string,
  playerAddress: string,
  nftKey: string,
  unlockId: number,
): string {
  if (!isOnChainAddress(playerAddress)) throw new Error("gate mint: recipient is not an on-chain account address");
  if (!GATE_KEY_RULE.test(nftKey)) throw new Error(`gate mint: key "${nftKey.slice(0, 64)}" is not one the gate accepts`);
  if (!Number.isSafeInteger(unlockId) || unlockId < 0) throw new Error("gate mint: unlock id must be a non-negative safe integer");

  return `
CALL_METHOD
  Address("${ACCOUNT}")
  "create_proof_of_amount"
  Address("${operatorBadge}")
  Decimal("1");

CALL_METHOD
  Address("${gate}")
  "mint"
  Address("${playerAddress}")
  "${nftKey}"
  ${unlockId}u64;
`.trim();
}

/** Last UTC day the "cap reached" line was logged, so the 30s worker logs it once a day. */
let capLoggedForDay: string | null = null;

/**
 * Claim the next mint to attempt, or null if there is none or today's
 * NFT_MINT_DAILY_CAP is used up (see services/mint-cap.ts).
 *
 * The cap check, the row claim (status → minting, attempts + 1) and the day's
 * counter increment are one transaction, so the count can never run behind
 * the attempts actually started. A row the cap holds back is not touched at
 * all: it keeps its status and attempt count and is claimed on a later day.
 */
export function claimNextMint(now: Date = new Date()): any | null {
  const db = getDb();
  const cap = getMintDailyCap();
  const day = utcDay(now);

  return db.transaction(() => {
    // Pick oldest pending or failed (with retries left)
    // The radix_address and nft_key filters are defence in depth — queueNftMint()
    // already rejects guests and every kind that is not a wallet collectible,
    // but a legacy row must never reach the manifest builder.
    const item = db.prepare(`
      SELECT q.*, u.id as unlock_id
      FROM nft_mint_queue q
      JOIN nft_unlocks u ON u.id = q.nft_unlock_id
      WHERE q.status IN ('pending', 'failed')
        AND q.attempts < ?
        AND q.radix_address LIKE 'account_%'
        AND q.nft_key IN (${WALLET_COLLECTIBLE_KEYS.map(() => "?").join(", ")})
      ORDER BY q.created_at ASC, q.id ASC
      LIMIT 1
    `).get(MAX_ATTEMPTS, ...WALLET_COLLECTIBLE_KEYS) as any;

    if (!item) return null;

    if (cap.limit !== null) {
      const started =
        (db.prepare("SELECT started FROM nft_mint_daily_count WHERE day = ?").get(day) as any)?.started ?? 0;
      if (started >= cap.limit) {
        if (capLoggedForDay !== day) {
          capLoggedForDay = day;
          console.warn(`[nft-minter] holding mints for ${day} (UTC): ${cap.describe}; ${started} started today. Queued mints are kept.`);
        }
        return null;
      }
    }

    db.prepare("UPDATE nft_mint_queue SET status = 'minting', attempts = attempts + 1 WHERE id = ?")
      .run(item.id);
    db.prepare(`
      INSERT INTO nft_mint_daily_count (day, started) VALUES (?, 1)
      ON CONFLICT(day) DO UPDATE SET started = started + 1
    `).run(day);

    return item;
  })();
}

/**
 * Process one pending mint from the queue.
 * Returns true if a mint was processed, false if the queue is empty or
 * today's mint cap is used up.
 */
/** Last misconfiguration / hold reason logged, so the 30s worker logs each one once. */
let mintPathLoggedReason: string | null = null;
let gateHoldLoggedReason: string | null = null;
/** Set when a gate mint is refused by a role; minting stays off until restart. */
let gateAuthHalted = false;

export async function processOneMint(): Promise<boolean> {
  const path = getMintPath();
  if (path.mode === "misconfigured") {
    if (mintPathLoggedReason !== path.reason) {
      mintPathLoggedReason = path.reason;
      console.error(`[nft-minter] not minting: ${path.reason}. Queued mints are kept.`);
    }
    return false;
  }
  if (path.mode === "resource" && (!NFT_RESOURCE || !NFT_MINTER_BADGE)) {
    return false; // NFT system not configured
  }
  if (path.mode === "gate") {
    if (gateAuthHalted) return false; // logged once when it was set
    let hold: GateHold;
    try {
      const { state, ledgerNow } = await fetchGateState(path.gate);
      hold = gateHoldFromState(state, ledgerNow);
    } catch (err: any) {
      hold = { hold: true, reason: `gate state read failed: ${String(err?.message ?? err).slice(0, 120)}` };
    }
    if (hold.hold) {
      if (gateHoldLoggedReason !== hold.reason) {
        gateHoldLoggedReason = hold.reason;
        console.warn(`[nft-minter] holding mints: ${hold.reason}. Queued mints are kept.`);
      }
      return false;
    }
    gateHoldLoggedReason = null;
  }

  const db = getDb();
  const item = claimNextMint();
  if (!item) return false;

  // `attempts` was read before the claim incremented it.
  console.log(`[nft-minter] Processing: ${item.nft_key} for ${item.radix_address.slice(0, 20)}... (attempt ${item.attempts + 1})`);

  try {
    // Get description from nft catalog
    const { getNftByKey } = require("../game/nfts");
    const nftDef = getNftByKey(item.nft_key);
    const description = nftDef?.description || `Achievement NFT: ${item.nft_name}`;

    // The on-chain local id must be unique across the whole resource, so it
    // cannot be the achievement key — every player unlocks "first_grid", and
    // the second mint of that id aborts as a duplicate. Suffixing the unlock
    // id makes it unique per player-achievement while `game_key` (passed
    // below, unchanged) still identifies which catalog design this is.
    // Derived from the row, not a counter, so a retry re-mints the same id
    // rather than minting a second NFT.
    const nftId = buildNftLocalId(item.nft_key, item.nft_unlock_id);

    const manifest = path.mode === "gate"
      ? buildGateMintManifest(path.gate, path.operatorBadge, item.radix_address, item.nft_key, item.nft_unlock_id)
      : buildMintManifest(
          item.radix_address,
          nftId,
          item.nft_key,
          item.nft_name,
          description,
          item.rarity,
        );

    const intentHash = await signAndSubmit(manifest);
    const result = await waitForCommit(intentHash);

    if (result.success) {
      // Mark as minted
      db.prepare(`
        UPDATE nft_mint_queue SET status = 'minted', tx_hash = ?, minted_at = strftime('%s','now')
        WHERE id = ?
      `).run(intentHash, item.id);

      // Update nft_unlocks table
      db.prepare("UPDATE nft_unlocks SET minted_on_chain = 1 WHERE id = ?")
        .run(item.nft_unlock_id);

      console.log(`[nft-minter] ✅ Minted ${item.nft_key}: ${intentHash}`);
      return true;
    } else {
      const fullStatus = JSON.stringify(result.status) ?? "";
      const errorMsg = failureText(result.status, fullStatus);
      // Not the row's fault (see classifyGateFailure): the fee is spent, but
      // the attempt is given back. An auth refusal also stops the worker.
      const kind = path.mode === "gate" ? classifyGateFailure(fullStatus) : null;
      if (kind) {
        db.prepare("UPDATE nft_mint_queue SET status = 'pending', attempts = MAX(attempts - 1, 0), last_error = ? WHERE id = ?")
          .run(errorMsg, item.id);
        if (kind === "auth") {
          gateAuthHalted = true;
          console.error(`[nft-minter] gate mint refused by a role (operator badge or collection minter rule); minting stopped until restart: ${errorMsg}`);
        } else {
          console.warn(`[nft-minter] gate refused ${item.nft_key} (paused or cap); row kept pending: ${errorMsg}`);
        }
        return true;
      }
      db.prepare("UPDATE nft_mint_queue SET status = 'failed', last_error = ? WHERE id = ?")
        .run(errorMsg, item.id);
      console.error(`[nft-minter] ❌ Failed ${item.nft_key}: ${errorMsg}`);
      return true;
    }
  } catch (err: any) {
    db.prepare("UPDATE nft_mint_queue SET status = 'failed', last_error = ? WHERE id = ?")
      .run(err.message.slice(0, 200), item.id);
    console.error(`[nft-minter] ❌ Error ${item.nft_key}: ${err.message}`);
    return true;
  }
}

/**
 * Get mint queue status for a player.
 */
export function getMintQueueStatus(address: string) {
  const db = getDb();
  return db.prepare(`
    SELECT nft_key, nft_name, rarity, status, tx_hash, attempts, created_at, minted_at
    FROM nft_mint_queue
    WHERE radix_address = ?
    ORDER BY created_at DESC
  `).all(address);
}

/**
 * Get overall queue stats (admin).
 */
export function getMintQueueStats() {
  const db = getDb();
  const pending = (db.prepare("SELECT COUNT(*) as c FROM nft_mint_queue WHERE status = 'pending'").get() as any)?.c ?? 0;
  const minting = (db.prepare("SELECT COUNT(*) as c FROM nft_mint_queue WHERE status = 'minting'").get() as any)?.c ?? 0;
  const minted = (db.prepare("SELECT COUNT(*) as c FROM nft_mint_queue WHERE status = 'minted'").get() as any)?.c ?? 0;
  const failed = (db.prepare("SELECT COUNT(*) as c FROM nft_mint_queue WHERE status = 'failed' AND attempts >= 3").get() as any)?.c ?? 0;
  return { pending, minting, minted, failed_permanent: failed };
}
