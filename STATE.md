# State

**This page says what is true. If any other document in this repository — the README, a design
doc, a code comment — disagrees with this page, this page wins**, per the rule in
[`CONTRIBUTING.md`](./CONTRIBUTING.md). It is a short digest of the maintainer's working record,
`docs/PROJECT-STATE.md`, which does not ship in this repository: it carries commit-level
citations, deploy records and a working history that are only useful with the full development
history in hand. Code comments that cite "PROJECT-STATE item N" refer to it. This page carries
the conclusions, not the derivation.

_Last written: 15 Nov 2026. On that date the deploy facts in "Right now" (PR #12 and #13
deployed 2026-11-13; live site on `main` at `d1aae0d`) and the direction and next steps were
checked. The
rest of the note below is the earlier header and was not re-read on 15 Nov 2026. Edited
26 Nov 2026 to record that day's deploy of `22dd1dc` and the owner's read-back after it (the
values named in "Deployed build"); nothing else was re-read. Edited 29 Nov 2026 against this
repository at `main` (`cbde224`) only: the Content-Security-Policy entry in "Switched off or not
built" (`next.config.ts`, `src/__tests__/security-headers.test.ts`,
`server/src/middleware/security-headers.ts`, and `next.config.ts` at `22dd1dc`) and the PRs
merged since the 2026-11-26 deploy (`git log 22dd1dc..main`), listed after "Deployed build".
Nothing on the live site or the host was re-read that day._

_Earlier header (2026-11-07, AEDT). Re-read on 2026-11-06: the deployed commit, the live site's public health endpoint,
`GET /api/token/info`, `GET /api/vault/nfts`, the response headers and `/gift`; and, on the
Radix Gateway (ledger state version 567581462), the NFT collection's supply and the v1-vault
entry. Everything else stands as written on 2026-10-13 against the live site's public API, the
deployed commit and `docs/PROJECT-STATE.md`, and was not re-read on 2026-11-06. Edited
2026-11-13 to record that day's deploy and the owner's read-back after it (the values named
in "Deployed build"; nothing else was re-read), and for code changes on `main` that are not
yet deployed (marked "not yet deployed" below)._

_Edited 28 Dec 2026 to record the deploys of `dc9f0e7` and `8748eaa` ("Deployed build" and the
Content-Security-Policy entry); nothing else was re-read._

_Edited 30 Dec 2026 for code changes on `main` that are **not yet deployed** (the "Not yet
deployed" block below, and the lines marked "not yet deployed" under "Right now", "Live today" and
"Switched off or not built"). Read that day: this repository's code and its tests only. Nothing on
the live site, the host or the ledger was read._

## Not yet deployed *(code on `main` since 2026-12-30; the live site still runs the build named below)*

Each line is backed by a test under `server/src/`; none has run on the live site.

- **Levels.** Level 2 stays at 2,000 XP and still pays 25 ROLLS. Levels 3 to 10 move to 15,000,
  30,000, 50,000, 75,000, 125,000, 200,000, 300,000 and 500,000 XP and pay no ROLLS. Migration 022
  recomputes each player's stored level from their XP, so some levels will read lower than before;
  XP is unchanged and ROLLS already paid for a level are not taken back.
- **One otter square per board**, placed after the other squares are drawn. A Daily Challenge
  board is still the same for everyone on a given day; a daily board started after the deploy has
  a different layout from one started before it on that day.
- **Collectibles are minted only when the player asks, and only two kinds can be:** First Grid
  (`first_grid`) and Grid Master (`ten_grids`), through `POST /api/nfts/:address/mint`, which needs
  a wallet sign-in. Every other achievement stays an app record. Migration 021 marks every mint
  still waiting in the queue as `skipped` (not `failed`); a skipped First Grid or Grid Master is
  queued again when its player asks. The daily mint cap is unchanged. The on-chain collection is
  unchanged.
- **"Play my rolls":** `POST /api/game/:address/board/play` plays up to 128 dice rolls in one
  request and one database transaction, with the same rules as single rolls. A wild card is played
  on the unfinished square that needs the most hits; power-ups are not used.
- **Lucky drops and the weekly tournament are removed.** The only rule that can accrue a coin
  reward is `milestone`: a fixed, published amount for a wallet's Nth finished board, when the
  operator has loaded a coin, or what is left of that coin if less than the amount remains. No coin
  reward depends on a dice result, a random draw or a leaderboard place. `POST /api/vault/setup`
  refuses `lucky_drop` and `tournament`; `POST /api/vault/tournament` answers 410 and accrues
  nothing; a `lucky_drop` or `tournament` row left in the database is ignored and not listed by
  `GET /api/vault/config`. A test reads the server source and fails if any code but the milestone
  rule writes a reward row.
- **Collectible re-asks are limited.** A mint that used up its three attempts can be asked for
  again once in 24 hours (the route answers 429 before that), and a mint put back goes to the end
  of the queue, so one account whose mints keep failing cannot take the day's capped mints.
  Not fixed here: a mint left in `minting` by a server restart is not retried.
- **Payout sheet.** `server/src/tools/payout-sheet.ts`, run by hand, prints one transaction manifest
  that pays every coin reward still owed from a prize account given as its argument: one
  refund-on-refusal deposit per player per coin, no fee line. It signs and sends nothing, and it
  does not load the server's env files (a test checks its imports); it reads `DB_PATH` and
  `RADIX_NETWORK` from the command's environment only. The manifest is checked by the Radix Engine
  Toolkit's static validation in the tests; it has not been previewed or submitted on any network.
  The sheet lists every reward not yet recorded as sent, so a send must be recorded before the
  sheet is run again, or the second sheet pays the same rewards twice; the tool prints this.
- **`POST /api/admin/rewards/sent` checks the ledger first.** It reads the transaction from the
  Gateway and records nothing unless it is committed as a success and, for a coin whose resource
  address is on record, each player's account received at least the owed amount in it. Deposits
  are added up per account per resource address, so two coin names on one resource cannot both
  pass on one deposit. When some deposits were refused, nothing is recorded and the reply lists
  every unpaid reward id and the ids that can be recorded in a second call. A coin with no
  resource address on record is recorded on the commit alone, and the reply names it. Not checked:
  which account paid, and how old the transaction is.
- **The page (not yet deployed).** Backed by tests under `src/lib/__tests__/` for the numbers and
  the text, and by one local browser run as a guest for the look; no wallet was connected in that run.
  - A **"Play my rolls"** button plays every roll the player holds in one request, replays the
    steps quickly (it can be skipped) and ends with a summary. While the replay runs, the dice,
    the wild card, the power-ups (use and buy) and Abandon are locked, because the rolls are
    already played on the server and the board on screen has not caught up. If the reply is lost,
    the page re-reads the board from the server. The locks are checked by tests that read the
    page source; no test drives the page in a browser.
  - A finished square **flips over to show its part of a picture**, and the board leans back a few
    degrees. This is CSS only. **The picture in the repository is a placeholder, not final art**
    (`public/pictures/placeholder.svg`), and the board says so.
  - The board shows **four named quarters** of sixteen squares each, counted by squares finished,
    and a line **"Next treat in N squares"** for the power-ups the server already gives at 8, 16,
    24, 32, 48 and 56 squares.
  - A **"Copy result"** button copies the board as an emoji grid plus one line of text. A square
    that is not finished is shown dark.
  - The **otter pop-up** no longer blocks play. It is a small note near the top of the window that
    takes no clicks and goes after two seconds; with the board scrolled under it, it sits over one
    row for those two seconds. Before this, the next roll cancelled the timer that hid the
    full-screen flash, so it could stay.
  - The Gallery has a **"Mint to my wallet"** button on First Grid and Grid Master once collected.
    A guest sees a line saying a wallet is needed. A mint whose last try failed says so and offers
    "Ask again".
  - How To Play has **"The Rules in Numbers"**: the dice chances, what a roll does, and the fixed
    coin gift rule with the gift table read from `GET /api/vault/config` (which now also returns
    the milestone list in force, whether coin gifts are switched on, and whether any of each coin
    is left; a coin with none left is not listed).
  - Text that described lucky drops, tournaments, ROLLS for levels 3 to 10, or every award as a
    wallet NFT is corrected on the play, shop, tokenomics, gift, landing and how-to-play pages.
  - Not built: ROLLS bought in the shop (switched off) are not kept apart from granted ROLLS, so
    nothing in the code stops a bought roll counting toward a finished board.

## Right now *(as of 2026-11-15, except where a line gives a different date)*

- **Deployed build.** The live site runs `main` at commit `8748eaa` (PR #70), deployed on
  2026-12-28 (UTC). PR #70 adds an admin task roll grant, a record of coins sent by hand, the
  level bonus on achievement XP and validation of the coin reward settings; migration 020 was
  applied. Read back that day: the server tests on the host passed (556 passed, 0 failed,
  2 skipped); after the restart the signer's custody check passed; both processes were online;
  the public health endpoint reported 54 player rows and 16 boards; `/` and `/play` answered 200;
  the pending-rewards admin route answered 401 without a token. Not tried: wallet sign-in, the
  play page in a browser, and the new admin routes with a token. No later read has been taken.
- **The deploy before that** was `dc9f0e7` on 2026-12-09 (UTC), over `22dd1dc` (2026-11-26):
  the mint-gate path and its watcher (both switched off on that day), migrations 018 and 019,
  the enforcing Content-Security-Policy (#43) and dependency updates.
- **Deployed 2026-11-26: the #13 review follow-ups.** Three changes, each with tests in
  `server/`. (1) `GET /api/vault/nfts` runs one holdings check at a time (concurrent requests
  share it), starts no new check for 30 seconds after one fails, and each call through the
  server's shared Gateway client (`services/gateway.ts`) gives up after 15 seconds; the signer
  and the wallet-login check make their own Gateway calls and are unchanged. This matters only once `NFT_TREASURY_ACCOUNT` names an account other than the
  signer; on 2026-11-13 production returned `treasury_address: null`, because the route refused
  the signer account before any Gateway read. (2) With `NODE_ENV=production` the server always
  loads `.env` and `secrets.env`, even when a test-runner marker is present in its environment
  (the pm2 config sets `NODE_ENV=production`). Run the server tests with `NODE_ENV` unset: with
  it set to `production` they load the operator's files instead of their own values. (3) The
  page-limit test now fails instead of hanging if the limit is removed. Also added:
  `.github/dependabot.yml` (weekly npm and GitHub Actions updates) and `minimatch` pinned to
  `11.0.3` for `@typescript-eslint/typescript-estree` (development dependency only).
- **Direction (owner, 2026-11-13).** Launch MEME GRID as a minimal, honest stack test: prove the
  stack can do the job or not, and why. Prizes follow effort rules and are signed by a person.
  No server key signs prizes. No raffles.
- **Next (planned, no dates set).** A dedicated prize account set up by the operator. A launch
  brief for contributors.
- **The prize-vault blueprint is not needed for this launch path**, because awards are signed
  by hand.

> Superseded 2026-11-15: the "Deployed build" entry below describes the #12 deploy only. The
> live site now runs the commit named in "Deployed build" above. Its read-back values are kept
> as a record of 2026-11-13.

- **Earlier deployed build (#12).** Commit `dad57e5157ac5bd49ef58e2a4d97bfd80b44df02` of this repository was
  deployed to the live site on 2026-11-13 (server restarted at about 05:19 UTC). Read back by the
  owner that day after the restart: migration 017 applied, `NFT_MINT_DAILY_CAP` set to 10, no
  guest id on the public leaderboard, `GET /api/vault/nfts` returning `treasury_address: null`,
  and the public health endpoint reporting 43 player rows and 16 boards. The previous deploy was
  commit `e445b4008fc88a4da5e07644b0e42de124a22ba6` on 2026-11-06, when the deploy directory
  became a checkout of this public repository (before that it was a private history repository
  with a local patch). This describes those days; it is not re-read automatically.
- **Live and maintained; feature work resumed 2026-11-07 (AEDT).** The game is deployed at
  [memegrid.radixguild.com](https://memegrid.radixguild.com) and playable. Its public health
  endpoint reported 43 player rows and 16 boards ever started on 2026-11-13, the same 16 as on
  2026-10-04, so no new board has been started since then; seven NFTs have been minted in total (the collection's
  supply on the Radix Gateway is 7, none burned). Currently there is no marketing or community
  programme. (Superseded 2026-11-15: the old "Next: the v2 vault and prize vault deploy" line is
  out of date; see "Next" above.) The repository is published as a working reference of what can be built on Radix.
- **One pseudonymous developer (`bigdev`), working with AI assistance.** No company, no token
  sale, no treasury beyond the accounts named in [`PROVENANCE.md`](./PROVENANCE.md).
  Independent of, and not backed, endorsed or affiliated with, the Radix Foundation or RDX Works.
  It runs as a companion to the [Radix Guild](https://radixguild.com), by the same operator.
- **No independent audit** of the blueprints or the server. The only review on file is the
  operator's own, and the v1 vault defect below is the proof that the self-review missed things.
- **The paid economy is off.** Boards are free (`BOARD_COST` is 0), rolls cost 1 ROLL from a
  server-side balance, and ROLLS come only from the one-time 15-ROLL grant, level-up bonuses and
  (since the 2026-12-28 deploy) the operator's task grants. Not yet deployed: only level 2 pays a
  bonus (see "Not yet deployed").
  Buying ROLLS with XRD is switched off: the v1 vault is retired and the v2 vault is not
  deployed. `GET /api/token/info` reports `vault_component: null` and `phase: 1`.
- **The NFT prize pool fails closed.** The server publishes a donation address and lists prizes
  held there only for resources named in `NFT_PRIZE_RESOURCE_ALLOWLIST`. That variable is unset
  in production, so `GET /api/vault/nfts` lists zero prizes by design, and no draw or raffle
  path exists in the code — the on-chain send is a `TODO`. Since the 2026-11-13 deploy the
  route also publishes no address at all when `NFT_TREASURY_ACCOUNT` is the server's signing
  account or holds a known custody badge, or when it cannot check either (production returns
  `treasury_address: null`, read back that day), and `/tokenomics` no longer shows a prize-pool
  or donation section. Since the #13 deploy (2026-11-13) that check also refuses when
  `deploy-state.json` cannot be read or a Gateway reply is malformed, reads every page of the
  account's holdings up to a page limit instead of refusing any account with more than one
  page, and serves its last answer through a Gateway outage for at most ten minutes.

## Live today

- **Play:** boards, rolls, lines, patterns, combos, levels, streaks, power-ups, the daily board,
  the leaderboard, guest play. Server-authoritative; randomness never leaves the server. Since
  the 2026-11-13 deploy the public leaderboard lists wallet accounts only, never a guest id
  (read back that day: none listed).
- **Wallet sign-in** via ROLA (Radix Off-Ledger Auth). The client requests persona and account
  proofs on connect; the server verifies them against the game's own dApp definition
  (`account_rdx128dfwn2l5us32hsglczh92mm3kn44ypefkmlv8kuyj0we5304jntfs`) and issues a session.
  Funding and spend routes require a proven session for wallet addresses
  (`required-for-wallets`). Guests are server-issued, HMAC-signed ids, metered per IP.
- **Achievement NFT minting** on Radix mainnet, from the game's own collection to the player's
  wallet, signed by a server-held key. 13 of the 23 catalogued NFTs are obtainable. On the live
  site a mint is queued when the achievement unlocks. Not yet deployed: a mint is queued only when
  the player asks, and only for First Grid and Grid Master (see "Not yet deployed").
  Since the 2026-11-13 deploy mints are capped per UTC day by `NFT_MINT_DAILY_CAP` (10 in
  production, read back that day): mints over the cap wait in the queue for the next day and
  are not marked failed. Unset on mainnet means paused (queued, none submitted).
- **Security headers** on every route of both halves; both processes listen on localhost only,
  behind a reverse proxy.

## Switched off or not built

- **XRD → ROLLS purchase.** Off. The v2 vault blueprint (`scrypto/meme-token`) is built and its
  ledger tests run in CI; deploying it has not happened and is not needed for the current launch
  path (awards are signed by hand). The deploy
  script (`server/src/services/deploy-meme-token.ts`) refuses to run on mainnet unless three
  distinct custody accounts are set — owner cold, owner backup, admin — none of them the
  deploying key. That rule is what the v1 vault failure produced.
- **The v1 vault is retired, and its 160 XRD was withdrawn on 2026-10-19.** Its owner and admin
  roles both resolve to one badge, and the owner rule can never be re-pointed. The key to the
  account that held that badge (`…z223v2x`) could not be found from 2026-08-20 until it was
  located on 2026-09-17; the operator holds it, and about 505 XRD that account held was moved to
  another operator-held account on 2026-10-04. On 2026-10-19 the badge moved from `…z223v2x` to
  another operator-held account (transaction
  `txid_rdx1ncfw8mgskr5xd4rfwahs4rdau6c035kwm4em4vnl3hy5gh5w6qdscu3rxk`), and about ten minutes
  later the vault's 160 XRD was withdrawn to that account
  (`txid_rdx1g4rjeg90szl4r3epev3gqdg0qlrj54s2kv42rn6ltg6rg03ajwgqgjxsz6`). A Gateway read on
  2026-11-06 shows the vault holding 0 XRD, not paused, with its owner and admin roles still
  requiring that badge. The component still accepts deposits from anyone who calls it directly;
  the game stopped routing any there on 2026-08-21 and has not routed purchases to v1 since. See
  [`docs/VAULT-V1-LOST.md`](docs/VAULT-V1-LOST.md).
- **The 10 unreachable NFTs.** Their unlock conditions name stats that nothing computes, or a
  dispatcher that does not exist (`docs/GAME-DESIGN-REVIEW.md` §3). Do not read the catalogue
  as "earn all 23".
- **On-chain reward distribution ("phase 2").** Rewards are database rows. No raffle, draw or
  on-chain payout path exists: the server sends no coins. Not yet deployed: a script prints a
  payout manifest for the operator to sign by hand (see "Not yet deployed").
- **Guild integration.** The game was designed as an engagement engine for the Radix Guild
  (`docs/GAME-MODEL-STRATEGY.md`). The feed that would credit Guild activity is designed, not
  built; nothing in this repository reads Guild data. The game has its own dApp definition, its
  own on-chain entities and its own signing key.
- **An enforcing Content-Security-Policy on the live Next.js app: deployed.** The API sends an
  enforcing policy, and since the 2026-12-09 deploy so does the app (PR #43). The public `/` was
  read on 2026-12-28 and answered with a `Content-Security-Policy` header.
- **The gift rails** (`/gift`). No destination is configured, so the page is a 404 by design.
- **The XRD faucet sends nothing.** `POST /api/faucet/:address/claim` records a `pending` claim
  and moves no XRD; sending is not built: no code calls the XRD send builder or marks a claim
  `sent`. Nothing in the web app calls the route, and the admin stats field `total_xrd_dispensed`
  adds up recorded claims, not XRD sent (code read 2026-11-26).

## Disclosures

- **The server's signing key is hot.** The same account signs NFT mints and holds the
  collection's minter badge. Until the 2026-11-13 deploy it was also what `/tokenomics` and
  `GET /api/vault/nfts` published as the prize-pool treasury; since then neither publishes it.
  The key and the badge it holds are unchanged. A dedicated prize vault that cannot hold badges
  was the earlier planned fix and is not done; as of 2026-11-15 the plan is a dedicated prize
  account set up by the operator, with awards signed by a person. Do not send anything of value to that account expecting a
  vault to hold it.
- **The MEME token's and the NFT collection's `dapp_definitions` metadata is locked** to the
  Radix Guild's dApp definition, the game's original home, and can only change with a redeploy.
  The game's current dApp definition (since 2026-11-11) claims no entities, and the Guild's
  released them on 2026-07-18.
- **The free-ROLLS faucet is mitigated, not closed.** Fabricated addresses are rejected,
  first-time funding needs a proven session, and newly funded wallets per IP per day are capped;
  a real keypair with a real signing flow is bounded only by that cap.
- **The row-bomb power-up completes cells without counting a roll** (`rolls_used`). This is
  recorded as open in [`docs/GAME-DESIGN-REVIEW.md`](docs/GAME-DESIGN-REVIEW.md) §1.2, and the
  `row_bomb` branch of `server/src/routes/powerups.ts` still does not increment the count
  (re-read 2026-11-25).
- **Telemetry:** server errors go to Sentry when a DSN is configured. Nothing else is collected
  beyond what the game needs to run.

See [`PROVENANCE.md`](./PROVENANCE.md) for who holds what authority and why the public history
is a single commit.
