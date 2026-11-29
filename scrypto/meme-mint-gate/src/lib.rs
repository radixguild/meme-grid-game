//! MEME GRID mint gate — the component meant to become the ONLY minter of the live
//! achievement collection.
//!
//! Design note: `docs/MINT-GATE.md`. Risk it addresses: `SECURITY.md`, "Open risks",
//! "The server's hot key holds the NFT minter badge".
//!
//! Today the live collection's mint rule is `minter badge OR owner badge`, and the server
//! mints straight off the resource (`server/src/services/nft-minter.ts`, `buildMintManifest`),
//! so the server's daily cap and checks bind only the server, not whoever holds the badge.
//! This gate moves those checks on-chain. It does nothing until the owner badge re-points the
//! collection's `minter` rule to `require(global_caller(<this component>))`; after that, every
//! mint passes through `mint` below, and the raw minter badge no longer mints.
//!
//! What `mint` enforces, for every caller, including a stolen operator badge:
//!   - the gate is not paused (a pause is set by the owner or the `pauser` role, which starts
//!     as deny-all, and lifted only by the owner);
//!   - a per-UTC-day cap on mints (`daily_cap`, set only by the owner, at most `MAX_DAILY_CAP`);
//!   - the achievement key is on the owner-maintained allowlist, and the NFT's name,
//!     description, rarity and icon come from that allowlist entry, not from the caller;
//!   - the local id is `<game_key>_<unlock_id>` (the same string `buildNftLocalId` produces for
//!     catalog keys), and a local id that already exists is refused, so a retry cannot mint twice;
//!   - the recipient is an account.
//!
//! The operator badge (held by the server) can call `mint` and nothing else. The owner role is
//! `OwnerRole::Updatable` and satisfied by EITHER of two badges, so losing one of them does not
//! freeze the gate (see docs/VAULT-V1-LOST.md for what a fixed owner rule cost before).
//!
//! The NFT data struct must match the live collection's schema field for field:
//! `scrypto/meme-nfts/src/lib.rs`, `MemeGridNft`.

use scrypto::prelude::*;

/// Upper bound on `daily_cap`, so a mistyped cap cannot open the gate wide. The owner can still
/// set any value from 0 to this.
pub const MAX_DAILY_CAP: u32 = 1_000;

/// Longest allowlisted key. `<key>_<u64>` is then at most 40 + 1 + 20 = 61 characters, inside the
/// 64-character limit on a string `NonFungibleLocalId`.
pub const MAX_KEY_LEN: usize = 40;
pub const MAX_NAME_LEN: usize = 64;
pub const MAX_DESCRIPTION_LEN: usize = 256;
pub const MAX_ICON_URL_LEN: usize = 256;

/// The rarity tiers the server's catalog uses (`server/src/game/nfts.ts`, `Rarity`).
pub const RARITIES: [&str; 6] = ["common", "uncommon", "rare", "epic", "legendary", "mythic"];

const SECONDS_PER_DAY: i64 = 86_400;

// ── NFT data (must match the live collection) ───────────────────────────

#[derive(ScryptoSbor, NonFungibleData)]
pub struct MemeGridNft {
    pub name: String,
    pub description: String,
    pub rarity: String,
    pub icon_url: Url,
    pub game_key: String,
}

// ── Allowlist entry ─────────────────────────────────────────────────────

#[derive(ScryptoSbor, Clone, Debug, PartialEq, Eq)]
pub struct CatalogEntry {
    pub name: String,
    pub description: String,
    pub rarity: String,
    pub icon_url: String,
}

/// Public read of the gate's state. `minted_today` is for the current UTC day: it reads 0 when
/// the last mint was on an earlier day, even though the stored counter resets only on the next
/// mint.
#[derive(ScryptoSbor, Clone, Debug, PartialEq, Eq)]
pub struct GateStatus {
    pub collection: ResourceAddress,
    pub paused: bool,
    pub daily_cap: u32,
    pub utc_day: i64,
    pub minted_today: u32,
    pub total_minted: u64,
    pub allowlisted_keys: u32,
}

// ── Events ──────────────────────────────────────────────────────────────

#[derive(ScryptoSbor, ScryptoEvent)]
pub struct GateMintEvent {
    pub local_id: NonFungibleLocalId,
    pub recipient: ComponentAddress,
    pub game_key: String,
    pub utc_day: i64,
    pub minted_today: u32,
}

#[derive(ScryptoSbor, ScryptoEvent)]
pub struct GatePausedEvent {}

#[derive(ScryptoSbor, ScryptoEvent)]
pub struct GateUnpausedEvent {}

#[derive(ScryptoSbor, ScryptoEvent)]
pub struct DailyCapSetEvent {
    pub daily_cap: u32,
}

#[derive(ScryptoSbor, ScryptoEvent)]
pub struct CatalogEntrySetEvent {
    pub game_key: String,
    pub entry: CatalogEntry,
}

#[derive(ScryptoSbor, ScryptoEvent)]
pub struct CatalogEntryRemovedEvent {
    pub game_key: String,
}

// ── Validation (plain functions, so they read the same as the panics) ──

fn validate_key(key: &str) {
    assert!(
        !key.is_empty() && key.len() <= MAX_KEY_LEN,
        "MintGate: key must be 1-{} characters",
        MAX_KEY_LEN
    );
    assert!(
        key.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_'),
        "MintGate: key may contain only a-z, 0-9 and _"
    );
}

fn validate_entry(entry: &CatalogEntry) {
    assert!(
        !entry.name.is_empty() && entry.name.len() <= MAX_NAME_LEN,
        "MintGate: name must be 1-{} bytes",
        MAX_NAME_LEN
    );
    assert!(
        !entry.description.is_empty() && entry.description.len() <= MAX_DESCRIPTION_LEN,
        "MintGate: description must be 1-{} bytes",
        MAX_DESCRIPTION_LEN
    );
    assert!(
        RARITIES.contains(&entry.rarity.as_str()),
        "MintGate: unknown rarity"
    );
    assert!(
        entry.icon_url.starts_with("https://")
            && entry.icon_url.len() <= MAX_ICON_URL_LEN
            && !entry.icon_url.bytes().any(|b| b.is_ascii_whitespace() || b == b'"'),
        "MintGate: icon_url must be an https URL of at most {} bytes, with no whitespace or quotes",
        MAX_ICON_URL_LEN
    );
}

fn utc_day_now() -> i64 {
    Clock::current_time_rounded_to_seconds()
        .seconds_since_unix_epoch
        .div_euclid(SECONDS_PER_DAY)
}

// ── Blueprint ───────────────────────────────────────────────────────────

#[blueprint]
#[events(
    GateMintEvent,
    GatePausedEvent,
    GateUnpausedEvent,
    DailyCapSetEvent,
    CatalogEntrySetEvent,
    CatalogEntryRemovedEvent
)]
mod meme_grid_mint_gate {

    enable_method_auth! {
        roles {
            // The server's badge. Mint only. Re-pointed by the owner to revoke a stolen badge.
            operator => updatable_by: [OWNER];
            // Pause only. Starts as deny-all (the owner can always pause through OWNER); the owner
            // can hand it to a separate guardian badge without giving that badge any other power.
            // Not a copy of the owner rule: a copy would keep an old owner badge able to pause
            // after the owner rule is rotated away from it.
            pauser   => updatable_by: [OWNER];
        },
        methods {
            mint          => restrict_to: [operator];
            pause         => restrict_to: [pauser, OWNER];
            unpause       => restrict_to: [OWNER];
            set_daily_cap => restrict_to: [OWNER];
            set_entry     => restrict_to: [OWNER];
            remove_entry  => restrict_to: [OWNER];
            status        => PUBLIC;
            get_entry     => PUBLIC;
        }
    }

    struct MemeGridMintGate {
        /// The collection this gate mints into. Fixed at instantiation.
        collection: NonFungibleResourceManager,
        daily_cap: u32,
        /// UTC day (days since 1970-01-01) that `minted_today` counts.
        day: i64,
        minted_today: u32,
        total_minted: u64,
        paused: bool,
        catalog: KeyValueStore<String, CatalogEntry>,
        allowlisted_keys: u32,
    }

    impl MemeGridMintGate {
        /// Instantiate the gate. It starts PAUSED with an EMPTY allowlist: the owner loads the
        /// allowlist and unpauses, which can share a transaction with the collection's minter
        /// re-point.
        ///
        /// - `collection`: the non-fungible resource to mint into (string local ids).
        /// - `owner_badge`, `backup_badge`: either one satisfies the owner role. Must differ.
        /// - `operator_badge`: the server's badge; may only call `mint`. Must differ from both.
        /// - `daily_cap`: mints per UTC day, at most `MAX_DAILY_CAP`.
        pub fn instantiate(
            collection: ResourceAddress,
            owner_badge: ResourceAddress,
            backup_badge: ResourceAddress,
            operator_badge: ResourceAddress,
            daily_cap: u32,
        ) -> Global<MemeGridMintGate> {
            assert!(
                collection
                    .as_node_id()
                    .is_global_non_fungible_resource_manager(),
                "MintGate: collection must be a non-fungible resource"
            );
            assert!(
                owner_badge != backup_badge,
                "MintGate: owner and backup badges must differ"
            );
            assert!(
                operator_badge != owner_badge && operator_badge != backup_badge,
                "MintGate: operator badge must differ from the owner and backup badges"
            );
            assert!(
                collection != owner_badge
                    && collection != backup_badge
                    && collection != operator_badge,
                "MintGate: the collection cannot also be a badge"
            );
            assert!(
                daily_cap <= MAX_DAILY_CAP,
                "MintGate: daily_cap above MAX_DAILY_CAP"
            );

            let owner_rule = rule!(require(owner_badge) || require(backup_badge));

            Self {
                collection: NonFungibleResourceManager::from(collection),
                daily_cap,
                day: utc_day_now(),
                minted_today: 0,
                total_minted: 0,
                paused: true,
                catalog: KeyValueStore::new(),
                allowlisted_keys: 0,
            }
            .instantiate()
            // Updatable, never Fixed: `Fixed` shows on-chain as `updater: "None"` and is what
            // stranded the v1 vault. The owner rule can re-point itself (set_owner_role), so
            // either badge can replace a lost or compromised other one.
            .prepare_to_globalize(OwnerRole::Updatable(owner_rule))
            .roles(roles!(
                operator => rule!(require(operator_badge));
                pauser   => rule!(deny_all);
            ))
            .metadata(metadata!(
                init {
                    "name"        => "MEME GRID Mint Gate", updatable;
                    "description" => "Mints MEME GRID achievement NFTs under an on-chain daily cap, pause and key allowlist", updatable;
                }
            ))
            .globalize()
        }

        /// Mint the allowlisted achievement `game_key` to `recipient` with local id
        /// `<game_key>_<unlock_id>`. Operator only. Returns the local id.
        pub fn mint(
            &mut self,
            recipient: ComponentAddress,
            game_key: String,
            unlock_id: u64,
        ) -> NonFungibleLocalId {
            assert!(!self.paused, "MintGate: paused");
            assert!(
                recipient.as_node_id().is_global_account(),
                "MintGate: recipient is not an account"
            );

            let entry: CatalogEntry = {
                let found = self
                    .catalog
                    .get(&game_key)
                    .expect("MintGate: game_key is not allowlisted");
                (*found).clone()
            };

            let today = utc_day_now();
            if today > self.day {
                self.day = today;
                self.minted_today = 0;
            }
            assert!(
                self.minted_today < self.daily_cap,
                "MintGate: daily cap reached"
            );

            // game_key passed validate_key when allowlisted, so this is at most 61 characters
            // of [a-z0-9_] and always a valid string local id.
            let local_id = NonFungibleLocalId::string(format!("{}_{}", game_key, unlock_id))
                .expect("MintGate: invalid local id");
            assert!(
                !self.collection.non_fungible_exists(&local_id),
                "MintGate: local id already minted"
            );

            let nft = self.collection.mint_non_fungible(
                &local_id,
                MemeGridNft {
                    name: entry.name,
                    description: entry.description,
                    rarity: entry.rarity,
                    icon_url: Url::of(entry.icon_url),
                    game_key: game_key.clone(),
                },
            );

            self.minted_today += 1;
            self.total_minted += 1;

            let mut account: Global<Account> = Global::from(recipient);
            account.try_deposit_or_abort(nft.into(), None);

            Runtime::emit_event(GateMintEvent {
                local_id: local_id.clone(),
                recipient,
                game_key,
                utc_day: self.day,
                minted_today: self.minted_today,
            });

            local_id
        }

        /// Stop all mints. Pauser or owner. Idempotent.
        pub fn pause(&mut self) {
            self.paused = true;
            Runtime::emit_event(GatePausedEvent {});
        }

        /// Resume mints. Owner only.
        pub fn unpause(&mut self) {
            self.paused = false;
            Runtime::emit_event(GateUnpausedEvent {});
        }

        /// Set mints per UTC day (0 stops minting without pausing). Owner only. Takes effect
        /// immediately against today's count.
        pub fn set_daily_cap(&mut self, daily_cap: u32) {
            assert!(
                daily_cap <= MAX_DAILY_CAP,
                "MintGate: daily_cap above MAX_DAILY_CAP"
            );
            self.daily_cap = daily_cap;
            Runtime::emit_event(DailyCapSetEvent { daily_cap });
        }

        /// Add or replace an allowlist entry. Owner only. Replacing an entry changes the data of
        /// later mints only; NFTs already minted keep their data (the collection denies updates).
        pub fn set_entry(
            &mut self,
            game_key: String,
            name: String,
            description: String,
            rarity: String,
            icon_url: String,
        ) {
            validate_key(&game_key);
            let entry = CatalogEntry {
                name,
                description,
                rarity,
                icon_url,
            };
            validate_entry(&entry);

            let existed = self.catalog.get(&game_key).is_some();
            self.catalog.insert(game_key.clone(), entry.clone());
            if !existed {
                self.allowlisted_keys += 1;
            }
            Runtime::emit_event(CatalogEntrySetEvent { game_key, entry });
        }

        /// Remove an allowlist entry. Owner only. Panics if the key is not allowlisted.
        pub fn remove_entry(&mut self, game_key: String) {
            self.catalog
                .remove(&game_key)
                .expect("MintGate: game_key is not allowlisted");
            self.allowlisted_keys -= 1;
            Runtime::emit_event(CatalogEntryRemovedEvent { game_key });
        }

        pub fn status(&self) -> GateStatus {
            let today = utc_day_now();
            GateStatus {
                collection: self.collection.address(),
                paused: self.paused,
                daily_cap: self.daily_cap,
                utc_day: today,
                minted_today: if today > self.day { 0 } else { self.minted_today },
                total_minted: self.total_minted,
                allowlisted_keys: self.allowlisted_keys,
            }
        }

        pub fn get_entry(&self, game_key: String) -> Option<CatalogEntry> {
            self.catalog.get(&game_key).map(|e| (*e).clone())
        }
    }
}
