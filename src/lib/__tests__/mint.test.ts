/**
 * The gallery's "Mint to my wallet" state for one unlocked award.
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mintState } from "../mint";

describe("mintState", () => {
  test("an award that is not a wallet collectible is app only, whatever else it says", () => {
    assert.equal(mintState({ nft_key: "five_grids" }), "app_only");
    assert.equal(mintState({ nft_key: "five_grids", wallet_collectible: false, mint_status: "pending" }), "app_only");
  });

  test("an older server that sends no flag shows no mint button", () => {
    assert.equal(mintState({ nft_key: "first_grid", mint_status: null }), "app_only");
  });

  test("nothing is queued until the player asks", () => {
    assert.equal(mintState({ nft_key: "first_grid", wallet_collectible: true, mint_status: null }), "can_ask");
    assert.equal(mintState({ nft_key: "first_grid", wallet_collectible: true }), "can_ask");
  });

  test("a mint skipped when mints went on request can be asked for", () => {
    assert.equal(mintState({ nft_key: "ten_grids", wallet_collectible: true, mint_status: "skipped" }), "can_ask");
  });

  test("a failed mint says so, and is not shown as never asked for", () => {
    assert.equal(mintState({ nft_key: "ten_grids", wallet_collectible: true, mint_status: "failed" }), "failed");
  });

  test("an asked-for mint reads as queued while it waits or runs", () => {
    assert.equal(mintState({ nft_key: "first_grid", wallet_collectible: true, mint_status: "pending" }), "queued");
    assert.equal(mintState({ nft_key: "first_grid", wallet_collectible: true, mint_status: "minting" }), "queued");
  });

  test("minted wins, from the queue row or from the unlock itself", () => {
    assert.equal(mintState({ nft_key: "first_grid", wallet_collectible: true, mint_status: "minted" }), "minted");
    assert.equal(mintState({ nft_key: "first_grid", wallet_collectible: true, minted_on_chain: 1, mint_status: "skipped" }), "minted");
  });
});
