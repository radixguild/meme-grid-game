# Mint gate — design note

**Status (2026-11-29): not deployed.** This note, the blueprint (`scrypto/meme-mint-gate`), its
ledger tests and a flag-gated server path exist in the repository. Nothing here is on mainnet,
and the server's flag is off by default. The risk it addresses is still open:
[`SECURITY.md`](../SECURITY.md), "Open risks", "The server's hot key holds the NFT minter badge".

## The problem, in one paragraph

The live achievement collection
(`resource_rdx1n2mt0t39c2ky2r99t39e78f9zmn8kxyngewutzrfmlku0sl0qv6gsf`) lets the minter badge
**or** the owner badge mint, with no on-chain checks (Gateway read, 2026-11-29). The server's
online account holds the minter badge and mints straight off the resource
(`server/src/services/nft-minter.ts`, `buildMintManifest`). The server's daily cap
(`NFT_MINT_DAILY_CAP`) and its other checks bind only the server's own code. Whoever holds that
key can mint any number of NFTs with any data, and can move the badge itself, which cannot be
recalled.

## The fix

A component, the **mint gate**, becomes the collection's only minter: the owner badge re-points
the collection's `minter` rule to `require(global_caller(<gate component>))`. The gate holds no
badge. The resource accepts a mint only when the gate's own code calls it, so every mint passes
the gate's checks. The raw minter badge then mints nothing.

The server keeps a key and a badge, but a weaker one: an **operator badge** that can only call
`mint`, inside limits the gate enforces.

## What `mint` enforces, for every caller

| Check | Where | Notes |
|---|---|---|
| Not paused | `mint` | Pause is set by the owner or the `pauser` role (deny-all until the owner assigns it), lifted only by the owner. The gate starts paused. |
| Per-UTC-day cap | `mint` | `daily_cap` mints per UTC day (validator clock, to the second). Owner sets it, 0 to `MAX_DAILY_CAP` (1,000). Refused mints do not count. |
| Allowlisted key | `mint` | The key must be on the owner's allowlist. The NFT's name, description, rarity and icon come from the allowlist entry, not from the caller. |
| Unique local id | `mint` | The gate builds the id as `<key>_<unlock_id>`, the same string `buildNftLocalId` gives for every catalog key, and refuses an id that exists. A retried mint cannot mint twice. |
| Recipient is an account | `mint` | Deposited with `try_deposit_or_abort`. |

What the caller still chooses: the recipient account, which allowlisted key, and the unlock id.
A thief with the operator badge can therefore mint at most `daily_cap` real catalog NFTs per day
to accounts of their choice, until the pause or an operator rotation.

## Roles

| Role | Rule at instantiation | Can | Changed by |
|---|---|---|---|
| Owner | owner badge **or** backup badge, `OwnerRole::Updatable` | unpause, set cap, edit allowlist, pause, re-point every role and the owner rule itself | the owner rule |
| `pauser` | deny-all | pause only | owner |
| `operator` | operator badge | `mint` only | owner |
| Public | — | `status`, `get_entry` | — |

`pauser` exists so the owner can give a separate guardian badge the power to pause and nothing
else. It starts as deny-all, not as a copy of the owner rule: a copy would leave an old owner
badge able to pause after the owner rule is rotated away from it (test:
`backup_badge_alone_can_act_as_owner_and_replace_a_lost_owner_badge`). Until a guardian is
assigned, pausing needs the cold owner badge, so the response to a theft waits on the owner;
assigning a guardian early shortens that.

The owner rule is `Updatable`, not `Fixed`. `Fixed` shows on-chain as `updater: "None"`, and is
what stranded the v1 vault's owner rule ([`docs/VAULT-V1-LOST.md`](./VAULT-V1-LOST.md), "The lesson
worth keeping").

**Proposed badge assignment (owner's choice, not decided here):** owner badge = the collection's
existing owner badge (`resource_rdx1thsd3yggc8upqh3eent2l8tlre6jescjflqxln87rl2uu079vejyew`);
backup badge = a new badge the owner creates and keeps under separate key material; operator
badge = a new badge for the server's account. `instantiate` refuses overlapping badges.

**`Updatable` recovers from a LOST badge, not a STOLEN one.** The owner rule is one-of-two, so
either badge alone is the full owner, and the gate is only as safe as the weaker of the two
custodies. A thief holding either badge can re-point the owner rule to leave the other out and
then lock it (the role-assignment module's `lock_owner`, which an `Updatable` owner can call);
the gate is then theirs for good. With the proposed assignment, the gate and the collection both
sit behind the one collection owner badge until step 6.

## Failure modes and recovery

| What happens | Effect | Recovery | Covered by a test |
|---|---|---|---|
| Server key / operator badge stolen | Thief mints ≤ `daily_cap` allowlisted NFTs per UTC day. No admin power. | Owner or `pauser` pauses; owner re-points `operator` to a new badge (old one is then inert); set the server's `NFT_MINT_OPERATOR_BADGE` to the new badge and restart it; only then the owner unpauses. If the gate is unpaused while the server still holds the old badge, the first refused mint stops the worker until restart (the row keeps its attempt; one fee is spent). | `stolen_operator_badge_is_capped_per_utc_day`, `…_is_stopped_by_a_cold_pause`, `…_has_no_admin_powers`, `rotating_the_operator_role_revokes_a_stolen_badge` |
| Thief exhausts the cap every day | Legitimate mints are refused (denial of service); no extra NFTs beyond the cap. | Same as above. In gate mode the server reads the gate's state before claiming a row and holds while the cap is used up or the gate is paused, so queued rows keep their attempts and no fee is spent. If the gate refuses for one of those two reasons anyway (a race), the fee is spent but the attempt is given back. | cap test; `gateHoldFromState` tests |
| Owner badge lost | Gate keeps working; backup badge alone acts as owner. | Backup re-points the owner rule to backup **or** a replacement badge. | `backup_badge_alone_can_act_as_owner_and_replace_a_lost_owner_badge` |
| Owner badge stolen | Thief can do anything the owner can on the gate, and on the collection (its updater rules are owner-badge only until step 6). | On the gate: the backup badge can re-point the owner rule only if it acts before the thief re-points and locks it; the race can be lost for good. On the collection: none until step 6. | gate side only (no lock test) |
| Backup badge stolen | Same as owner badge stolen, on the gate: either badge alone is the full owner. | Owner badge races the thief, as above. If lost, the collection's owner badge can re-point the collection's `minter` away from the gate. | — |
| Backup badge lost | No immediate effect. | Owner re-points the owner rule to owner **or** a new backup. | `owner_rule_is_updatable_not_fixed` |
| Both owner and backup lost | Gate: owner powers gone; minting continues within the last cap until the operator is gone. | None on the gate. The collection's owner badge (if that is not also lost) can re-point the collection's minter away from the gate. | — |
| Gate bug or wrong allowlist | Mints refused or wrong data. | Owner fixes the allowlist, or re-points the collection's `minter` rule to a new gate (or back to a badge). NFTs already minted cannot be changed (data updates denied). | allowlist tests |
| Thief pre-claims future ids | The caller picks `unlock_id`, and server ids are sequential, so a thief can mint `<key>_<next id>` to themselves inside the cap. The server's later mint of that id fails ("local id already minted"), the row is marked failed, and that player does not get the NFT. | Bounded by the cap. The watcher (below) flags each affected queue row as `preclaimed_row`: from the unknown mint's local id, as soon as the row is queued, or from `last_error`. Until the watcher PR, `last_error` kept the first 200 characters of the whole status JSON, which start with `ledger_state`, so the refusal text was probably cut off; it now keeps the Gateway's `error_message` (`failureText`). The player's NFT is still not minted; the owner decides how to make that player whole. | `same_unlock_cannot_mint_twice_…`; `mint-gate-watch.test.ts` |
| Thief mints go unnoticed | Thief NFTs carry the same data as legitimate ones, so nothing on-chain tells them apart. | **Detected when the watcher is on, not prevented.** With `NFT_MINT_WATCH=1` the server pages the gate's committed transactions from the Gateway and flags every `GateMintEvent` whose intent hash this server never submitted (`unknown_mint`), as a log line (`[mint-watch] ALERT`) and in the admin stats (`mint_watch`). Someone still has to read the log or the admin page, then pause: nothing pages a person, and the server cannot pause the gate. The watcher trusts the server's database, so a thief who controls the server box itself can hide from it. Off by default; not run against a deployed gate yet. Keep `daily_cap` near real need, not the 1,000 maximum. | `mint-gate-watch.test.ts` (constructed Gateway responses) |
| Server catalog key not on the allowlist | Each such row costs one fee and is marked failed (`game_key is not allowlisted`). | Allowlist every catalog key at step 4 before unpausing. | `removed_key_can_no_longer_be_minted` |
| Raw minter badge after the re-point | Cannot mint. It holds no other role on the collection, and cannot re-point `minter` (`minter_updater` = owner badge). | — | `after_repoint_gate_mints_catalog_data_and_raw_badge_cannot`, `only_the_owner_badge_can_repoint_the_collection_minter` |
| Server flag on before the re-point | Every gate mint fails Unauthorized and costs a fee; each failure uses one of the row's 3 attempts. | Turn the flag off, or finish the re-point. | `before_repoint_gate_cannot_mint_and_raw_badge_can` |
| Flag set to an unrecognised value (`on`, `yes`) | Worker mints nothing and logs why. | Set `1`/`true` or `0`/`false`. | `mint-gate-path.test.ts` |
| Re-point done, flag still off | Every raw-badge mint fails Unauthorized. | Turn the flag on. | same |
| Midnight skew between server and validator clocks | The server's UTC day and the gate's can differ; a mint near midnight can be refused for the cap. | Set the gate cap ≥ the server's `NFT_MINT_DAILY_CAP`, so the gate binds only on a key thief. | day-boundary assertions in the cap test |

The account that holds the operator badge still pays fees and holds XRD; a stolen key can still
move those. The gate bounds minting only.

## Rollout (steps 3–6 of the plan; each is an owner action)

Agents prepare manifests and run `/transaction/preview`; the owner signs. Wallet-signed manifests
carry no `lock_fee` (the wallet adds it).

**What can be undone.** Steps 3 and 4 can be reversed with the collection owner badge: an
unwired gate does nothing, and the re-point can be pointed back at the raw badge (test:
`collection_minter_can_be_repointed_back_from_the_gate_to_the_raw_badge`). One-way: moving the raw
minter badge out of the server account (step 5; it cannot be recalled), locking the collection's
updater rules, and the gate's own `lock_owner` (test:
`a_locked_owner_rule_cannot_be_reclaimed_but_the_collection_can_cut_the_gate_off`).
If step 4 is reversed and the gate is wired again later, the watcher counts its "own mints"
check from its own restart (see "Watcher" below), so raw-badge mints made in between do not show
as a blind warning.

**Checks before and during the rollout (owner ruling, 2 Dec 2026: no Stokenet rehearsal).**
There is no Stokenet run of these steps. What stands in for one:
- **Ledger tests in CI** (`scrypto/meme-mint-gate/tests/lib.rs`, below), against a stand-in
  collection, not the live resource.
- **A mainnet `/transaction/preview` of every manifest before the owner signs it.**
- **Step 3 deploys the gate paused, with an empty allowlist and no power:** the collection's
  minter rule does not name it until step 4, so it cannot mint.
- **The reverse re-point** (step 4 undone, minter rule back to the raw badge) is covered by the
  ledger test `collection_minter_can_be_repointed_back_from_the_gate_to_the_raw_badge` on the
  stand-in collection, and its manifest is previewed on mainnet before step 4 is signed, so the
  way back is checked before the way in.
- **Gateway shapes on the real gate.** The gate state field names the mint worker reads
  (`paused`, `daily_cap`, `day`, `minted_today`) and the refused-mint error text it matches
  (`MintGate: paused`, `MintGate: daily cap reached`, `MintGate: local id already minted`) come
  from the blueprint and the ledger tests, not from a live Gateway. They are checked on the real
  paused gate at step 3 (state read-back; a previewed mint should be refused with
  `MintGate: paused`), and again at the first gate mints in step 4, with a low `daily_cap`.

`deploy-mint-gate.ts` can still target Stokenet (`RADIX_NETWORK=stokenet`); that support is left in
the code but is not part of this plan.

3. **Deploy the gate.** Publish the `meme_mint_gate` package from a CI artifact
   (`scrypto-build.yml` publishes `meme_mint_gate.wasm`/`.rpd` with `SHA256SUMS`), then call
   `MemeGridMintGate::instantiate(collection, owner_badge, backup_badge, operator_badge,
   daily_cap)`. It starts paused with an empty allowlist. Read the component back from the
   Gateway: the owner role's `updater` should read `Owner`; `None` would mean a fixed rule.

   Runbook (tooling: `server/src/services/deploy-mint-gate.ts`, helpers in
   `mint-gate-deploy.ts`; both dry-run by default):

   The tool reads its settings from the shell and from this project's own `server/secrets.env`
   and `server/.env`, which it loads before it works out the network and the signing account
   (`server/src/services/deploy-env.ts`). A variable set in the shell wins over the same name in
   the files, so the `GATE_*` inputs can be given on the command line. The dry run and
   `--apply` print the network in their header line, and `--badges` prints the account it proved:
   check them before going on.

   a. **Badges.** On the server box, `deploy-mint-gate.ts --badges` (with `GATE_OWNER_BADGE`,
      `GATE_BACKUP_ACCOUNT`) first proves that `BOT_PRIVATE_KEY` controls the configured account
      (`assertSignerCustody`; it stops if not), and that `GATE_OWNER_BADGE` exists and, on
      mainnet, is the collection's `minter_updater` badge (it stops if not: that badge becomes the
      operator badge's locked recaller; this matches the collection before step 6, and must be
      revisited before the tooling is reused after step 6). It then prints and previews two wallet manifests. The **operator badge** (supply 1) goes to that proven account. It cannot be
      withdrawn, the owner badge can recall it, and both of those rules are locked. The recaller
      is that one owner badge, so with the proposed assignment the operator badge, the gate and
      the collection all rest on it until step 6. A plain badge without these roles would let a
      stolen server key move it (rotating `operator` still revokes it). Ledger test:
      `hardened_operator_badge_mints_cannot_move_and_owner_can_recall`. The **backup owner badge**
      (supply 1, movable) goes to the account you name. Both manifests passed a mainnet
      `/transaction/preview` on 2026-11-29 with fixture accounts, run by the author and again by
      the #52 review. You sign both in the wallet, then add both badges to the registry.
   b. **Artifacts.** Download `scrypto-build-<sha>` for the merged `main` commit (`gh run
      download`). The script checks `meme_mint_gate.wasm`/`.rpd` against its `SHA256SUMS`. That
      file comes in the same download, so on its own it catches corruption, not substitution:
      also pass `--expect-wasm-sha256 <hex>`, using the `meme_mint_gate.wasm` line that the
      `sha256sum` step printed in that run's log.
   c. **Dry run.** Set `GATE_COLLECTION`, `GATE_OWNER_BADGE`, `GATE_BACKUP_BADGE`,
      `GATE_OPERATOR_BADGE` and `GATE_DAILY_CAP`, then run `deploy-mint-gate.ts --artifacts
      <dir>`. It checks the inputs and that all four addresses exist. It checks the badges:
      the owner badge is the collection's `minter_updater` badge, owner and backup supply 1 or 2, and the operator badge must match the recipe in (a), so a
      plain movable badge is refused. It warns if `GATE_DAILY_CAP` is below the server's
      `NFT_MINT_DAILY_CAP`, previews the publish, and prints the instantiate manifest.
   d. **Apply** (you): the same command with `--apply`. It proves custody first. The server key
      pays the fees; neither transaction needs or grants a badge. It then runs a strict
      read-back and fails unless every check passes: the package is the one just published and
      its code hash is the CI wasm, and its definition is the blueprint's (method-to-role auth
      exactly as `enable_method_auth!` declares it, locked; every method runs the wasm export of
      its own name with the receiver the source declares, since the engine only checks that a
      named export exists; royalties off and locked; auth lives in
      the package definition, not the wasm, so a doctored `.rpd` with the CI wasm would otherwise
      pass); the blueprint is `MemeGridMintGate`; the owner rule is
      **exactly** owner badge OR backup badge and can be updated; the operator rule is exactly
      the operator badge; the pauser rule is deny-all; and the collection, paused and cap are as
      asked. Results are written to `deploy-state.json` `mintGate`. If the publish commits and the
      instantiate does not, re-run with `--package <package>` to resume; it first checks that
      the package's code is the CI wasm. If you sign the instantiate in a wallet instead, nothing
      reads it back automatically: step 3e is then the only check.
   e. **Verify from your own machine.** The box that deployed the gate is the one whose key the
      gate is meant to distrust, so its read-back is not enough on its own. On your machine, with
      no key, run `deploy-mint-gate.ts --verify <component> --package <package> --artifacts
      <dir>` with the same `GATE_*` values (`--artifacts` is required; it checks the package's
      code and definition). Take the component and package addresses from the
      transactions you saw, not from the box. A gate that fails `--verify` must not be wired.
4. **Load the allowlist and switch the server.** Only after step 3e passes for the exact
   component address you are about to wire. Owner calls `set_entry` once per catalog key
   (`server/src/game/nfts.ts`). Then, in ONE owner transaction: a proof of the collection owner
   badge, `SET_ROLE` on the collection (`Main`, `minter`,
   `require(global_caller(<gate>))`), and the gate's `unpause`. One proof covers both only if the
   gate's owner badge is the collection's owner badge; with any other assignment the transaction
   needs a proof of each. Then set the server's
   `NFT_MINT_VIA_GATE=1`, `NFT_MINT_GATE_COMPONENT`, `NFT_MINT_OPERATOR_BADGE`, deploy and
   restart. Between the transaction and the restart, mints fail and stay queued. Set
   `NFT_MINT_WATCH=1` in the same change. At the first mainnet gate mints, check the admin page's
   `mint_watch` block: **"Own mints seen" must go above 0** once the server's first gate mint is
   older than one watch interval, and there must be no warning and no `unknown_mint`. "Own mints
   seen" at 0 with gate mints in the queue means the watcher is blind, not that the gate is clean
   (see "Watcher" below). Also save one real `/stream/transactions` page holding a server gate
   mint and compare it with the test fixture (event `name`, `emitter.entity.entity_address`,
   field kinds, the `<id>` form of the local id, `utc_day` as a string).
5. **Retire the raw minter badge.** After step 4 it already mints nothing. The owner decides
   whether to move it to cold storage or leave it. A Gateway read on 2026-11-29 (in the PR #51
   review) shows the raw minter badge (`resource_rdx1t5ykfc…a48r8s`) with supply 1, `withdrawer`
   allow-all, `recaller` deny-all, and `burner` and `burner_updater` deny-all: it can be moved,
   and it cannot be recalled or burned, and that cannot be changed. Keep `NFT_MINTER_BADGE` set
   while the raw badge stays in the server account: the treasury guard uses it to know the account
   holds a custody badge. In gate mode the worker no longer needs it to start
   (`config/env.ts`, `nftMinterRequired`).
6. **Collection updaters.** Owner re-points the collection's `minter_updater`,
   `burner_updater` and `non_fungible_data_updater_updater` to owner badge **or** backup badge
   (later a DAO badge), so losing the one collection owner badge no longer freezes them.
   An option to weigh here, not chosen: Radix's native Access Controller (engine blueprint
   `AccessController`, scrypto 1.3.1: `create`, `create_proof`, `lock_primary_role`,
   `initiate_recovery_as_*`, `timed_confirm_recovery`) can hold the owner badge behind primary,
   recovery and confirmation roles, instead of a hand-rolled backup badge. Unlike a one-of-two
   rule, its recovery and confirmation roles (and timed recovery) can lock and replace a stolen
   primary, so it also bears on theft, and could hold the gate's own owner badge too.

## What is native and what is custom

Minting, NFT storage, role rules and badge checks are the Radix engine's own (a native
non-fungible resource and its role assignment). The gate adds checks an access rule cannot
express: counting mints per day, a pause flag, an allowlist of NFT data, building the
`<key>_<unlock_id>` local id and refusing one that exists, and requiring the recipient to be an
account. A rule can require a badge or a signature; it cannot count.

## Server change (behind a flag)

`server/src/services/nft-minter.ts`:

- `NFT_MINT_VIA_GATE` — `1` or `true` = gate path; unset, `0` or `false` = the existing resource
  path; anything else = mint nothing and log why.
- `NFT_MINT_GATE_COMPONENT`, `NFT_MINT_OPERATOR_BADGE` — required when the flag is on, and must be
  addresses on the server's network. If either is missing or malformed the worker mints nothing
  and logs why; it does not fall back to the raw badge.
- Before claiming a row, the worker reads the gate's state (Gateway `/state/entity/details`) and
  holds while the gate is paused, its cap is 0, or today's cap is used up. An unreadable state
  also holds. The parser expects the Gateway's programmatic JSON to name the struct's fields
  (`paused`, `daily_cap`, `day`, `minted_today`); that has not been checked against a deployed
  gate, and if the names are absent the worker holds rather than mints. Check it at step 3.
- The hold compares days on the ledger's clock (the Gateway response's
  `ledger_state.proposer_round_timestamp`), which is the clock the gate counts by, not the
  server's.
- After a failed gate mint: a pause or cap refusal returns the row to pending with its attempt
  given back; a role refusal (`operator` badge or collection `minter` rule) does the same and
  stops the worker until restart, so a misconfiguration costs one fee, not the queue. This
  depends on the Gateway status carrying the engine's error text, which has not been checked
  against a real gate failure; if it does not, rows fail and use attempts as before. Check it at
  step 3.
- `buildGateMintManifest` proves the operator badge and calls `mint(recipient, key, unlock_id)`.
  It throws on malformed inputs before a fee is spent; it cannot know whether a key is on the
  gate's allowlist.
- `NFT_MINT_OPERATOR_BADGE` is added to the treasury guard's custody-badge set, so the NFT
  treasury route never treats the operator account as a treasury.

Tests: `server/src/services/__tests__/mint-gate-path.test.ts`.

## Watcher: gate mints the server did not make

`server/src/services/mint-gate-watch.ts`, off unless `NFT_MINT_WATCH` is `1`/`true`; needs
`NFT_MINT_GATE_COMPONENT`. Read-only: it holds no key and signs nothing, so it runs whether or not
the mint worker does.

- Every `NFT_MINT_WATCH_INTERVAL_SECONDS` (default 300) it posts to the Gateway's
  `/stream/transactions` with `affected_global_entities_filter: [<gate>]`, `order: Asc`,
  `kind_filter: User`, the `receipt_events` opt-in, and `from_ledger_state` one past the last state
  version it finished. Every mint writes the gate's state, so the gate is an affected entity of
  every mint transaction.
- For each committed transaction, each `GateMintEvent` emitted by the gate is compared with the
  server's records: a match on `nft_mint_queue.tx_hash` is the server's; a hash only in the
  signer's `transactions` table is the server's but unrecorded in the queue (`unrecorded_mint`, a
  warning: the worker writes `tx_hash` only after the commit wait succeeds); anything else is
  `unknown_mint`. The signer writes the `transactions` row before it submits, so a fresh
  server mint is never flagged while it waits for commit.
- `preclaimed_row`: a queue row, not yet minted, whose local id an unknown mint took (checked
  again every run, so a row queued later is still linked), or a failed row whose `last_error`
  says `local id already minted`. One alert per row.
- Findings go to the `mint_gate_alerts` table (migration 018), one `[mint-watch] ALERT` (or
  `WARN`) log line each, and the `mint_watch` block of `GET /api/admin/stats`, which the admin
  page shows. The saved state version moves only after a page's findings are stored; a Gateway
  error or a page it cannot read stops the run, is shown as `last_error`, and is re-read next run.
- **Unconfirmed shapes.** The request and the event JSON (programmatic SBOR with `field_name`,
  the local id printed as `<id>`) follow the Gateway's documented schema. No gate is deployed, so
  the tests use constructed responses, not recorded ones. The gate cannot mint at step 3, so the
  first real `GateMintEvent` is checked at the first mainnet gate mints (step 4). A field the
  parser cannot read shows up as a run error or an alert with a parse note. An event name,
  emitter path or filter that does not match the real Gateway shows up only through the positive
  control below: the parser skips those events without an error.
- **Positive control ("own mints seen").** Every gate-mint transaction the watcher sees that the
  server submitted is stored (`mint_gate_own_seen`, migration 019); the ones a queue row holds as
  `tx_hash` are counted as "own mints seen", per run and in total, in the admin status (the total
  also takes in a mint first seen as `unrecorded_mint` once the worker has written its `tx_hash`;
  the per-run number does not). After a
  run that read the stream to its end, it lists queue rows the server minted through this gate
  before that run started (with 60 s of slack) that no run saw. If there are any, it logs
  `[mint-watch] WARN blind` and sets `blind_warning`, and the admin panel turns red. Rows minted
  before the watcher first saw `NFT_MINT_VIA_GATE` on for the same gate are not checked (they went
  through the raw badge); a server mint first seen as `unrecorded_mint` counts as seen. The check
  is time-based (`nft_mint_queue.minted_at`), because the queue stores no ledger state version.
  "First saw" is counted again from each watcher start, because the mint path changes only with a
  restart and the watcher may have been off in between: after a rollback to the raw badge and a
  later return to the gate, the raw-badge mints made in between are not reported as missed. The
  cost: gate mints made before a restart that no run had checked yet are not checked, and a blind
  warning from before a restart clears at the first run that reads to the end of the stream; it
  is raised again by the next gate mint that goes unseen. "Own mints seen" is not reset by a
  restart.
- **Admin panel red state.** The panel border is red when there are `unknown_mint` or
  `preclaimed_row` findings, when the last run failed, when no run has finished in 3 intervals,
  or when the blind warning is set (`warnings` in the status).
- **Never rejects.** A run catches its own errors, including a failed database read of the saved
  state version and a failed write of `last_error`, and the scheduled tick catches anything left,
  so a database fault in the watcher is caught and logged; it does not reach the process as an
  unhandled rejection (tests: "runs never reject" in `mint-gate-watch.test.ts`). The saved state
  version stays where it was and the next interval tries again.
- Not covered: a thief who controls the server box can write the records the watcher trusts;
  findings reach no one who is not reading the log or the admin page.
- **Known limits (not built).** (1) A watcher run that lands between a server mint's commit and the
  worker's `tx_hash` write files it as `unrecorded_mint`, and that alert is not re-checked or
  cleared later (it does count as seen for the positive control). (2) The watcher sees only mints
  through `NFT_MINT_GATE_COMPONENT`; a mint by any other minter of the collection (the raw minter
  badge before step 4, or another gate) is not seen. A resource-level watch would cover every
  minter. (3) `preclaimed_row` from `last_error` flags any row the gate refused with
  "local id already minted", without checking who minted that id; no path was found where the
  server's own retry does this, but it is not ruled out by a check.

## What the ledger tests do and do not show

`scrypto/meme-mint-gate/tests/lib.rs` runs in CI (`ci.yml`, Scrypto job) against a **stand-in**
collection built to match the 2026-11-29 Gateway read of the live one (string ids, the
`MemeGridNft` shape, `minter` = minter badge or owner badge, `minter_updater` = owner badge). It
is not the live resource. The live re-point still needs a `/transaction/preview` against mainnet
before the owner signs.
