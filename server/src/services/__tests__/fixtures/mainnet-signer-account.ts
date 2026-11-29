/**
 * Side-effect import: sets the variables that signer.ts reads at import time,
 * for a test that builds mainnet manifests. Import it FIRST. Imports are
 * hoisted, so a plain `process.env.X = …` line above the other imports runs
 * too late.
 *
 * The account is MAINNET_ACCOUNTS[3] from src/__tests__/fixtures/addresses.ts
 * (derived from a fixed fake public key; no private key exists for it).
 */
process.env.RADIX_NETWORK = "mainnet";
process.env.RADIX_MAINNET_ADDRESS = "account_rdx12x4vcumquj08f5lz8w2uc2a45zdftp7n8wrx3050884teuljl5ej7h";

export {};
