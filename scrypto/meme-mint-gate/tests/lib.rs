//! Ledger tests for the MEME GRID mint gate (Scrypto 1.3, scrypto-test).
//!
//! Run on Linux: `cd scrypto && cargo test -p meme-mint-gate` (the wasm build is Linux-only).
//!
//! The collection here is a STAND-IN for the live one, built to match what a public Gateway read
//! showed for `resource_rdx1n2mt0t39c2ky2r99t39e78f9zmn8kxyngewutzrfmlku0sl0qv6gsf` on
//! 2026-11-29 (SECURITY.md, "Open risks"): string local ids, the `MemeGridNft` data shape,
//! `minter` = minter badge OR owner badge, `minter_updater` = owner badge, burning and data
//! updates denied with owner-badge updaters. It is not the live resource; its resource-level
//! owner role is `None` here because nothing in these tests depends on it.
//!
//! What these tests pin:
//!   - before the re-point the gate cannot mint, and the raw minter badge can (the live state);
//!   - the owner badge can re-point `minter` to `global_caller(gate)`, after which the gate
//!     mints and the raw minter badge does not;
//!   - a stolen operator badge is capped per UTC day, is stopped by a pause, cannot lift the
//!     pause, change the cap, edit the allowlist, rotate roles or take the owner role, and is
//!     revoked by re-pointing the `operator` role;
//!   - either the owner badge or the backup badge alone can act as owner and re-point the owner
//!     rule (recovery from one lost badge);
//!   - allowlist, unique-id and recipient checks, and instantiate-time config checks.

use scrypto::prelude::*;
use scrypto_test::prelude::*;

use meme_mint_gate::{CatalogEntry, GateStatus, MAX_DAILY_CAP};

/// Same field order and types as `MemeGridNft` in scrypto/meme-nfts and scrypto/meme-mint-gate.
/// ManifestSbor so a test manifest can create the stand-in collection and mint off it directly.
#[derive(ScryptoSbor, ManifestSbor, NonFungibleData, Debug, Clone, PartialEq, Eq)]
struct LiveNftData {
    name: String,
    description: String,
    rarity: String,
    icon_url: Url,
    game_key: String,
}

/// 2026-11-29T00:00:00Z in milliseconds.
const DAY0_MS: i64 = 1_795_910_400_000;
const DAY_MS: i64 = 86_400_000;

#[derive(Clone, Copy)]
struct Actor {
    pk: Secp256k1PublicKey,
    account: ComponentAddress,
}

impl Actor {
    fn signer(&self) -> Vec<NonFungibleGlobalId> {
        vec![NonFungibleGlobalId::from_public_key(&self.pk)]
    }
}

struct Test {
    ledger: DefaultLedgerSimulator,
    /// Cold account holding the collection's owner badge (also an owner badge of the gate).
    owner: Actor,
    /// A second, separate account holding the gate's backup owner badge.
    backup: Actor,
    /// The server's hot account: holds the raw minter badge (as today) and the operator badge.
    server: Actor,
    player: Actor,
    owner_badge: ResourceAddress,
    backup_badge: ResourceAddress,
    minter_badge: ResourceAddress,
    operator_badge: ResourceAddress,
    collection: ResourceAddress,
    gate: ComponentAddress,
}

fn new_actor(ledger: &mut DefaultLedgerSimulator) -> Actor {
    let (pk, _sk, account) = ledger.new_allocated_account();
    Actor { pk, account }
}

/// Set the ledger clock to `ms` (must not go backwards).
fn set_time(t: &mut Test, ms: i64) {
    // Read the round each time rather than counting: an epoch change resets it.
    let next = t.ledger.get_consensus_manager_state().round.number() + 1;
    t.ledger
        .advance_to_round_at_timestamp(Round::of(next), ms)
        .expect_commit_success();
}

/// Ledger, actors, badges, stand-in collection and a gate (paused, empty allowlist, cap 3).
/// Does NOT re-point the collection's minter rule.
fn setup_unwired() -> Test {
    let mut ledger = LedgerSimulatorBuilder::new().build();
    let owner = new_actor(&mut ledger);
    let backup = new_actor(&mut ledger);
    let server = new_actor(&mut ledger);
    let player = new_actor(&mut ledger);

    let owner_badge = ledger.create_fungible_resource(dec!(1), 0, owner.account);
    let backup_badge = ledger.create_fungible_resource(dec!(1), 0, backup.account);
    let minter_badge = ledger.create_fungible_resource(dec!(1), 0, server.account);
    let operator_badge = ledger.create_fungible_resource(dec!(1), 0, server.account);

    // Stand-in for the live collection's role layout.
    let roles = NonFungibleResourceRoles {
        mint_roles: mint_roles! {
            minter         => rule!(require(minter_badge) || require(owner_badge));
            minter_updater => rule!(require(owner_badge));
        },
        burn_roles: burn_roles! {
            burner         => rule!(deny_all);
            burner_updater => rule!(require(owner_badge));
        },
        non_fungible_data_update_roles: non_fungible_data_update_roles! {
            non_fungible_data_updater         => rule!(deny_all);
            non_fungible_data_updater_updater => rule!(require(owner_badge));
        },
        ..Default::default()
    };
    let manifest = ManifestBuilder::new()
        .lock_fee_from_faucet()
        .create_non_fungible_resource(
            OwnerRole::None,
            NonFungibleIdType::String,
            true,
            roles,
            metadata!(),
            None::<BTreeMap<NonFungibleLocalId, LiveNftData>>,
        )
        .build();
    let collection = ledger
        .execute_manifest(manifest, vec![])
        .expect_commit_success()
        .new_resource_addresses()[0];

    let package = ledger.compile_and_publish(this_package!());
    let manifest = ManifestBuilder::new()
        .lock_fee_from_faucet()
        .call_function(
            package,
            "MemeGridMintGate",
            "instantiate",
            manifest_args!(collection, owner_badge, backup_badge, operator_badge, 3u32),
        )
        .build();
    let gate = ledger
        .execute_manifest(manifest, vec![])
        .expect_commit_success()
        .new_component_addresses()[0];

    let mut t = Test {
        ledger,
        owner,
        backup,
        server,
        player,
        owner_badge,
        backup_badge,
        minter_badge,
        operator_badge,
        collection,
        gate,
    };
    set_time(&mut t, DAY0_MS + 12 * 3_600_000);
    t
}

/// `setup_unwired` + allowlist two keys + the owner's one wiring transaction: re-point the
/// collection's minter rule to the gate and unpause.
fn setup() -> Test {
    let mut t = setup_unwired();
    set_entry(&mut t, "first_grid", "common").expect_commit_success();
    set_entry(&mut t, "meme_lord", "mythic").expect_commit_success();
    let manifest = ManifestBuilder::new()
        .lock_fee_from_faucet()
        .create_proof_from_account_of_amount(t.owner.account, t.owner_badge, dec!(1))
        .set_main_role(
            t.collection,
            "minter",
            rule!(require(global_caller(t.gate))),
        )
        .call_method(t.gate, "unpause", manifest_args!())
        .build();
    let signer = t.owner.signer();
    t.ledger
        .execute_manifest(manifest, signer)
        .expect_commit_success();
    t
}

// ── Manifest helpers ────────────────────────────────────────────────────

/// Call a gate method with a proof of `badge` from `actor`'s account (or no proof).
fn call_gate(
    t: &mut Test,
    actor: &Actor,
    badge: Option<ResourceAddress>,
    method: &str,
    args: impl ResolvableArguments,
) -> TransactionReceipt {
    let mut b = ManifestBuilder::new().lock_fee_from_faucet();
    if let Some(badge) = badge {
        b = b.create_proof_from_account_of_amount(actor.account, badge, dec!(1));
    }
    let manifest = b.call_method(t.gate, method, args).build();
    t.ledger.execute_manifest(manifest, actor.signer())
}

fn owner_call(t: &mut Test, method: &str, args: impl ResolvableArguments) -> TransactionReceipt {
    let owner = t.owner;
    let badge = t.owner_badge;
    call_gate(t, &owner, Some(badge), method, args)
}

fn server_call(t: &mut Test, method: &str, args: impl ResolvableArguments) -> TransactionReceipt {
    let server = t.server;
    let badge = t.operator_badge;
    call_gate(t, &server, Some(badge), method, args)
}

fn set_entry(t: &mut Test, key: &str, rarity: &str) -> TransactionReceipt {
    owner_call(
        t,
        "set_entry",
        manifest_args!(
            key.to_string(),
            format!("Name of {key}"),
            format!("Description of {key}"),
            rarity.to_string(),
            format!("https://memegrid.radixguild.com/nfts/{rarity}.svg")
        ),
    )
}

/// The operator (server) mints `key` for `unlock_id` to the player.
fn op_mint(t: &mut Test, key: &str, unlock_id: u64) -> TransactionReceipt {
    let player = t.player.account;
    server_call(t, "mint", manifest_args!(player, key.to_string(), unlock_id))
}

/// Mint straight off the collection with the raw minter badge, as
/// server/src/services/nft-minter.ts `buildMintManifest` does today.
fn raw_badge_mint(t: &mut Test, local_id: &str) -> TransactionReceipt {
    let mut entries = BTreeMap::new();
    entries.insert(
        NonFungibleLocalId::string(local_id).unwrap(),
        LiveNftData {
            name: "Anything".to_string(),
            description: "Arbitrary data".to_string(),
            rarity: "mythic".to_string(),
            icon_url: Url::of("https://example.com/x.svg"),
            game_key: "anything".to_string(),
        },
    );
    let manifest = ManifestBuilder::new()
        .lock_fee_from_faucet()
        .create_proof_from_account_of_amount(t.server.account, t.minter_badge, dec!(1))
        .mint_non_fungible(t.collection, entries)
        .try_deposit_entire_worktop_or_abort(t.server.account, None)
        .build();
    let signer = t.server.signer();
    t.ledger.execute_manifest(manifest, signer)
}

fn status(t: &mut Test) -> GateStatus {
    let manifest = ManifestBuilder::new()
        .lock_fee_from_faucet()
        .call_method(t.gate, "status", manifest_args!())
        .build();
    t.ledger
        .execute_manifest(manifest, vec![])
        .expect_commit_success()
        .output::<GateStatus>(1)
}

fn player_nfts(t: &mut Test) -> Decimal {
    let (player, collection) = (t.player.account, t.collection);
    t.ledger.get_component_balance(player, collection)
}

fn is_auth_failure(receipt: &TransactionReceipt) {
    receipt.expect_specific_failure(|e| {
        matches!(
            e,
            RuntimeError::SystemModuleError(SystemModuleError::AuthError(..))
        )
    });
}

/// An auth failure whose failed rules name `role` (e.g. the collection's `minter`, the gate's
/// `operator`), so a test cannot pass because a DIFFERENT role refused the call.
fn is_auth_failure_on_role(receipt: &TransactionReceipt, role: &str) {
    let needle = format!("RoleKey {{ key: \"{role}\" }}");
    receipt.expect_specific_failure(|e| {
        matches!(
            e,
            RuntimeError::SystemModuleError(SystemModuleError::AuthError(..))
        ) && format!("{e:?}").contains(&needle)
    });
}

// ── Wiring: the re-point is what retires the raw minter badge ───────────

#[test]
fn before_repoint_gate_cannot_mint_and_raw_badge_can() {
    let mut t = setup_unwired();
    set_entry(&mut t, "first_grid", "common").expect_commit_success();
    owner_call(&mut t, "unpause", manifest_args!()).expect_commit_success();

    // The gate is not yet the collection's minter: the RESOURCE's `minter` role refuses it
    // (not the gate's `operator` role, which the same badge passes after the re-point).
    is_auth_failure_on_role(&op_mint(&mut t, "first_grid", 1), "minter");
    // Today's live state: the raw minter badge mints arbitrary data with no on-chain check.
    raw_badge_mint(&mut t, "anything_1").expect_commit_success();
}

#[test]
fn after_repoint_gate_mints_catalog_data_and_raw_badge_cannot() {
    let mut t = setup();

    op_mint(&mut t, "first_grid", 42).expect_commit_success();
    assert_eq!(player_nfts(&mut t), dec!(1));

    let data: LiveNftData = t.ledger.get_non_fungible_data(
        t.collection,
        NonFungibleLocalId::string("first_grid_42").unwrap(),
    );
    assert_eq!(
        data,
        LiveNftData {
            name: "Name of first_grid".to_string(),
            description: "Description of first_grid".to_string(),
            rarity: "common".to_string(),
            icon_url: Url::of("https://memegrid.radixguild.com/nfts/common.svg"),
            game_key: "first_grid".to_string(),
        },
        "NFT data must come from the allowlist entry, not the caller"
    );

    is_auth_failure_on_role(&raw_badge_mint(&mut t, "anything_2"), "minter");

    let s = status(&mut t);
    assert_eq!(s.total_minted, 1);
    assert_eq!(s.minted_today, 1);
    assert!(!s.paused);
    assert_eq!(s.allowlisted_keys, 2);
    assert_eq!(s.collection, t.collection);
}

#[test]
fn only_the_owner_badge_can_repoint_the_collection_minter() {
    let mut t = setup_unwired();
    // The server account (raw minter + operator badges) tries to make itself the sole minter.
    let manifest = ManifestBuilder::new()
        .lock_fee_from_faucet()
        .create_proof_from_account_of_amount(t.server.account, t.minter_badge, dec!(1))
        .create_proof_from_account_of_amount(t.server.account, t.operator_badge, dec!(1))
        .set_main_role(t.collection, "minter", rule!(require(t.operator_badge)))
        .build();
    let signer = t.server.signer();
    is_auth_failure_on_role(&t.ledger.execute_manifest(manifest, signer), "minter_updater");
}

// ── A stolen operator badge ─────────────────────────────────────────────

#[test]
fn stolen_operator_badge_is_capped_per_utc_day() {
    let mut t = setup(); // cap 3, clock at 12:00 UTC on day 0

    for id in 1..=3 {
        op_mint(&mut t, "meme_lord", id).expect_commit_success();
    }
    op_mint(&mut t, "meme_lord", 4).expect_commit_failure_containing_error("MintGate: daily cap reached");
    assert_eq!(player_nfts(&mut t), dec!(3));

    // Still day 0 at 23:59:59.
    set_time(&mut t, DAY0_MS + DAY_MS - 1_000);
    op_mint(&mut t, "meme_lord", 5).expect_commit_failure_containing_error("MintGate: daily cap reached");

    // 00:00:00 UTC, day 1: a fresh allowance of exactly the cap.
    set_time(&mut t, DAY0_MS + DAY_MS);
    assert_eq!(status(&mut t).minted_today, 0);
    for id in 6..=8 {
        op_mint(&mut t, "meme_lord", id).expect_commit_success();
    }
    op_mint(&mut t, "meme_lord", 9).expect_commit_failure_containing_error("MintGate: daily cap reached");
    assert_eq!(player_nfts(&mut t), dec!(6));
    assert_eq!(status(&mut t).total_minted, 6);
}

#[test]
fn stolen_operator_badge_is_stopped_by_a_cold_pause() {
    let mut t = setup();
    op_mint(&mut t, "first_grid", 1).expect_commit_success();

    owner_call(&mut t, "pause", manifest_args!()).expect_commit_success();
    op_mint(&mut t, "first_grid", 2).expect_commit_failure_containing_error("MintGate: paused");

    // The operator cannot lift the pause.
    is_auth_failure(&server_call(&mut t, "unpause", manifest_args!()));
    op_mint(&mut t, "first_grid", 3).expect_commit_failure_containing_error("MintGate: paused");
    assert_eq!(player_nfts(&mut t), dec!(1));

    // The owner can.
    owner_call(&mut t, "unpause", manifest_args!()).expect_commit_success();
    op_mint(&mut t, "first_grid", 4).expect_commit_success();
}

#[test]
fn stolen_operator_badge_has_no_admin_powers() {
    let mut t = setup();
    let player = t.player.account;
    let operator_badge = t.operator_badge;
    let server = t.server;

    is_auth_failure(&server_call(&mut t, "pause", manifest_args!()));
    is_auth_failure(&server_call(&mut t, "unpause", manifest_args!()));
    is_auth_failure(&server_call(&mut t, "set_daily_cap", manifest_args!(MAX_DAILY_CAP)));
    is_auth_failure(&server_call(
        &mut t,
        "set_entry",
        manifest_args!(
            "evil".to_string(),
            "Evil".to_string(),
            "Evil".to_string(),
            "mythic".to_string(),
            "https://example.com/evil.svg".to_string()
        ),
    ));
    is_auth_failure(&server_call(&mut t, "remove_entry", manifest_args!("first_grid".to_string())));

    // Nor can it rotate roles or take the owner role.
    for manifest in [
        ManifestBuilder::new()
            .lock_fee_from_faucet()
            .create_proof_from_account_of_amount(server.account, operator_badge, dec!(1))
            .set_main_role(t.gate, "operator", rule!(allow_all))
            .build(),
        ManifestBuilder::new()
            .lock_fee_from_faucet()
            .create_proof_from_account_of_amount(server.account, operator_badge, dec!(1))
            .set_main_role(t.gate, "pauser", rule!(require(operator_badge)))
            .build(),
        ManifestBuilder::new()
            .lock_fee_from_faucet()
            .create_proof_from_account_of_amount(server.account, operator_badge, dec!(1))
            .set_owner_role(t.gate, rule!(require(operator_badge)))
            .build(),
    ] {
        is_auth_failure(&t.ledger.execute_manifest(manifest, server.signer()));
    }

    // And it cannot mint anything off-allowlist.
    server_call(&mut t, "mint", manifest_args!(player, "evil".to_string(), 1u64))
        .expect_commit_failure_containing_error("MintGate: game_key is not allowlisted");
}

#[test]
fn rotating_the_operator_role_revokes_a_stolen_badge() {
    let mut t = setup();
    let new_operator_badge = t
        .ledger
        .create_fungible_resource(dec!(1), 0, t.server.account);

    let manifest = ManifestBuilder::new()
        .lock_fee_from_faucet()
        .create_proof_from_account_of_amount(t.owner.account, t.owner_badge, dec!(1))
        .set_main_role(t.gate, "operator", rule!(require(new_operator_badge)))
        .build();
    let signer = t.owner.signer();
    t.ledger.execute_manifest(manifest, signer).expect_commit_success();

    // The old badge no longer mints: the gate's `operator` role refuses it.
    is_auth_failure_on_role(&op_mint(&mut t, "first_grid", 1), "operator");

    // The new one does.
    let server = t.server;
    let player = t.player.account;
    call_gate(
        &mut t,
        &server,
        Some(new_operator_badge),
        "mint",
        manifest_args!(player, "first_grid".to_string(), 2u64),
    )
    .expect_commit_success();
}

#[test]
fn pauser_role_can_be_handed_to_a_guardian_with_pause_power_only() {
    let mut t = setup();
    let guardian = new_actor(&mut t.ledger);
    let guardian_badge = t.ledger.create_fungible_resource(dec!(1), 0, guardian.account);

    let manifest = ManifestBuilder::new()
        .lock_fee_from_faucet()
        .create_proof_from_account_of_amount(t.owner.account, t.owner_badge, dec!(1))
        .set_main_role(t.gate, "pauser", rule!(require(guardian_badge)))
        .build();
    let signer = t.owner.signer();
    t.ledger.execute_manifest(manifest, signer).expect_commit_success();

    call_gate(&mut t, &guardian, Some(guardian_badge), "pause", manifest_args!())
        .expect_commit_success();
    is_auth_failure(&call_gate(&mut t, &guardian, Some(guardian_badge), "unpause", manifest_args!()));
    is_auth_failure(&call_gate(
        &mut t,
        &guardian,
        Some(guardian_badge),
        "set_daily_cap",
        manifest_args!(10u32),
    ));
    assert!(status(&mut t).paused);
}

/// The operator badge as docs/MINT-GATE.md's step-3 runbook creates it: withdrawing denied (a
/// stolen key cannot move it out of the server account), recall allowed to the owner badge (the
/// owner can take it back), both rules locked. It must still prove, so the gate accepts it.
#[test]
fn hardened_operator_badge_mints_cannot_move_and_owner_can_recall() {
    let mut t = setup();
    let owner_badge = t.owner_badge;
    let roles = FungibleResourceRoles {
        withdraw_roles: withdraw_roles! {
            withdrawer         => rule!(deny_all);
            withdrawer_updater => rule!(deny_all);
        },
        recall_roles: recall_roles! {
            recaller         => rule!(require(owner_badge));
            recaller_updater => rule!(deny_all);
        },
        ..Default::default()
    };
    let manifest = ManifestBuilder::new()
        .lock_fee_from_faucet()
        .create_fungible_resource(OwnerRole::None, true, 0, roles, metadata!(), Some(dec!(1)))
        .try_deposit_entire_worktop_or_abort(t.server.account, None)
        .build();
    let hardened = t
        .ledger
        .execute_manifest(manifest, vec![])
        .expect_commit_success()
        .new_resource_addresses()[0];

    // Owner points the gate's operator role at it.
    let manifest = ManifestBuilder::new()
        .lock_fee_from_faucet()
        .create_proof_from_account_of_amount(t.owner.account, owner_badge, dec!(1))
        .set_main_role(t.gate, "operator", rule!(require(hardened)))
        .build();
    let signer = t.owner.signer();
    t.ledger.execute_manifest(manifest, signer).expect_commit_success();

    // It proves and mints.
    let (server, player) = (t.server, t.player.account);
    call_gate(&mut t, &server, Some(hardened), "mint", manifest_args!(player, "first_grid".to_string(), 1u64))
        .expect_commit_success();

    // The server key cannot move it out.
    let manifest = ManifestBuilder::new()
        .lock_fee_from_faucet()
        .withdraw_from_account(server.account, hardened, dec!(1))
        .try_deposit_entire_worktop_or_abort(t.player.account, None)
        .build();
    is_auth_failure_on_role(&t.ledger.execute_manifest(manifest, server.signer()), "withdrawer");

    // The owner badge recalls it.
    let vault = t.ledger.get_component_vaults(server.account, hardened)[0];
    let manifest = ManifestBuilder::new()
        .lock_fee_from_faucet()
        .create_proof_from_account_of_amount(t.owner.account, owner_badge, dec!(1))
        .recall(InternalAddress::new_or_panic(vault.0), dec!(1))
        .try_deposit_entire_worktop_or_abort(t.owner.account, None)
        .build();
    let signer = t.owner.signer();
    t.ledger.execute_manifest(manifest, signer).expect_commit_success();
    assert_eq!(t.ledger.get_component_balance(server.account, hardened), dec!(0));
    assert_eq!(t.ledger.get_component_balance(t.owner.account, hardened), dec!(1));
}

// ── Owner recovery ──────────────────────────────────────────────────────

#[test]
fn backup_badge_alone_can_act_as_owner_and_replace_a_lost_owner_badge() {
    let mut t = setup();
    owner_call(&mut t, "pause", manifest_args!()).expect_commit_success();

    // The owner badge is "lost". The backup badge, from its own account, unpauses...
    let backup = t.backup;
    let backup_badge = t.backup_badge;
    call_gate(&mut t, &backup, Some(backup_badge), "unpause", manifest_args!())
        .expect_commit_success();

    // ...and re-points the owner rule to itself OR a freshly made replacement badge.
    let replacement = t.ledger.create_fungible_resource(dec!(1), 0, backup.account);
    let manifest = ManifestBuilder::new()
        .lock_fee_from_faucet()
        .create_proof_from_account_of_amount(backup.account, backup_badge, dec!(1))
        .set_owner_role(t.gate, rule!(require(backup_badge) || require(replacement)))
        .build();
    t.ledger
        .execute_manifest(manifest, backup.signer())
        .expect_commit_success();

    // The lost owner badge no longer acts as owner, and keeps no pause power either: `pauser`
    // starts as deny-all rather than as a copy of the owner rule.
    is_auth_failure(&owner_call(&mut t, "set_daily_cap", manifest_args!(1u32)));
    is_auth_failure(&owner_call(&mut t, "pause", manifest_args!()));

    // The replacement does.
    call_gate(&mut t, &backup, Some(replacement), "set_daily_cap", manifest_args!(1u32))
        .expect_commit_success();
    assert_eq!(status(&mut t).daily_cap, 1);
}

#[test]
fn owner_rule_is_updatable_not_fixed() {
    let mut t = setup();
    // The owner badge alone can rotate the owner rule (a Fixed owner role would refuse this).
    let new_badge = t.ledger.create_fungible_resource(dec!(1), 0, t.owner.account);
    let manifest = ManifestBuilder::new()
        .lock_fee_from_faucet()
        .create_proof_from_account_of_amount(t.owner.account, t.owner_badge, dec!(1))
        .set_owner_role(t.gate, rule!(require(new_badge) || require(t.backup_badge)))
        .build();
    let signer = t.owner.signer();
    t.ledger.execute_manifest(manifest, signer).expect_commit_success();

    let owner = t.owner;
    call_gate(&mut t, &owner, Some(new_badge), "pause", manifest_args!()).expect_commit_success();
}

#[test]
fn no_badge_no_access() {
    let mut t = setup();
    let stranger = new_actor(&mut t.ledger);
    let player = t.player.account;
    is_auth_failure_on_role(
        &call_gate(
            &mut t,
            &stranger,
            None,
            "mint",
            manifest_args!(player, "first_grid".to_string(), 1u64),
        ),
        "operator",
    );
    is_auth_failure(&call_gate(&mut t, &stranger, None, "pause", manifest_args!()));
    // Reads are public.
    let entry = {
        let manifest = ManifestBuilder::new()
            .lock_fee_from_faucet()
            .call_method(t.gate, "get_entry", manifest_args!("first_grid".to_string()))
            .build();
        t.ledger
            .execute_manifest(manifest, stranger.signer())
            .expect_commit_success()
            .output::<Option<CatalogEntry>>(1)
    };
    assert_eq!(entry.map(|e| e.rarity), Some("common".to_string()));
}

#[test]
fn a_locked_owner_rule_cannot_be_reclaimed_but_the_collection_can_cut_the_gate_off() {
    // The theft case docs/MINT-GATE.md warns about: a thief with the BACKUP badge makes the owner
    // rule theirs alone and locks it. The real owner badge cannot take the gate back...
    let mut t = setup();
    let (backup, backup_badge) = (t.backup, t.backup_badge);
    let manifest = ManifestBuilder::new()
        .lock_fee_from_faucet()
        .create_proof_from_account_of_amount(backup.account, backup_badge, dec!(1))
        .set_owner_role(t.gate, rule!(require(backup_badge)))
        .lock_owner_role(t.gate)
        .build();
    t.ledger.execute_manifest(manifest, backup.signer()).expect_commit_success();

    let manifest = ManifestBuilder::new()
        .lock_fee_from_faucet()
        .create_proof_from_account_of_amount(t.owner.account, t.owner_badge, dec!(1))
        .set_owner_role(t.gate, rule!(require(t.owner_badge)))
        .build();
    let signer = t.owner.signer();
    t.ledger.execute_manifest(manifest, signer).expect_commit_failure();
    let manifest = ManifestBuilder::new()
        .lock_fee_from_faucet()
        .create_proof_from_account_of_amount(backup.account, backup_badge, dec!(1))
        .set_owner_role(t.gate, rule!(require(t.owner_badge)))
        .build();
    t.ledger.execute_manifest(manifest, backup.signer()).expect_commit_failure();

    // ...but the collection's owner badge can re-point the collection's minter away from the gate.
    let manifest = ManifestBuilder::new()
        .lock_fee_from_faucet()
        .create_proof_from_account_of_amount(t.owner.account, t.owner_badge, dec!(1))
        .set_main_role(t.collection, "minter", rule!(deny_all))
        .build();
    let signer = t.owner.signer();
    t.ledger.execute_manifest(manifest, signer).expect_commit_success();
    is_auth_failure_on_role(&op_mint(&mut t, "first_grid", 1), "minter");
}

#[test]
fn collection_minter_can_be_repointed_back_from_the_gate_to_the_raw_badge() {
    // The step-4 rollback: the owner badge undoes the re-point.
    let mut t = setup();
    op_mint(&mut t, "first_grid", 1).expect_commit_success();
    let manifest = ManifestBuilder::new()
        .lock_fee_from_faucet()
        .create_proof_from_account_of_amount(t.owner.account, t.owner_badge, dec!(1))
        .set_main_role(
            t.collection,
            "minter",
            rule!(require(t.minter_badge) || require(t.owner_badge)),
        )
        .build();
    let signer = t.owner.signer();
    t.ledger.execute_manifest(manifest, signer).expect_commit_success();

    raw_badge_mint(&mut t, "anything_9").expect_commit_success();
    is_auth_failure_on_role(&op_mint(&mut t, "first_grid", 2), "minter");
}

// ── Mint checks ─────────────────────────────────────────────────────────

#[test]
fn same_unlock_cannot_mint_twice_and_same_key_mints_for_many_unlocks() {
    let mut t = setup();
    op_mint(&mut t, "first_grid", 7).expect_commit_success();
    // A retry of the same unlock is refused, so a retried worker never mints a second NFT.
    op_mint(&mut t, "first_grid", 7)
        .expect_commit_failure_containing_error("MintGate: local id already minted");
    // The same achievement for a different unlock (another player) is fine.
    op_mint(&mut t, "first_grid", 8).expect_commit_success();
    assert_eq!(player_nfts(&mut t), dec!(2));
}

#[test]
fn refused_mints_do_not_use_up_the_daily_cap() {
    let mut t = setup(); // cap 3
    op_mint(&mut t, "first_grid", 1).expect_commit_success();
    op_mint(&mut t, "first_grid", 1)
        .expect_commit_failure_containing_error("MintGate: local id already minted");
    op_mint(&mut t, "nope", 2)
        .expect_commit_failure_containing_error("MintGate: game_key is not allowlisted");
    op_mint(&mut t, "first_grid", 2).expect_commit_success();
    op_mint(&mut t, "first_grid", 3).expect_commit_success();
    assert_eq!(status(&mut t).minted_today, 3);
}

#[test]
fn removed_key_can_no_longer_be_minted() {
    let mut t = setup();
    owner_call(&mut t, "remove_entry", manifest_args!("meme_lord".to_string()))
        .expect_commit_success();
    op_mint(&mut t, "meme_lord", 1)
        .expect_commit_failure_containing_error("MintGate: game_key is not allowlisted");
    assert_eq!(status(&mut t).allowlisted_keys, 1);
    owner_call(&mut t, "remove_entry", manifest_args!("meme_lord".to_string()))
        .expect_commit_failure_containing_error("MintGate: game_key is not allowlisted");
}

#[test]
fn mints_to_a_preallocated_account() {
    // Real players' accounts are preallocated (virtual) until first use; the recipient check
    // must accept them, not only allocated accounts.
    let mut t = setup();
    let (_pk, _sk, virtual_player) = t.ledger.new_preallocated_account();
    server_call(&mut t, "mint", manifest_args!(virtual_player, "first_grid".to_string(), 1u64))
        .expect_commit_success();
    assert_eq!(t.ledger.get_component_balance(virtual_player, t.collection), dec!(1));
}

#[test]
fn several_mints_in_one_transaction_cannot_pass_the_cap() {
    let mut t = setup(); // cap 3
    let (server, player, gate, badge) = (t.server, t.player.account, t.gate, t.operator_badge);
    let mut b = ManifestBuilder::new()
        .lock_fee_from_faucet()
        .create_proof_from_account_of_amount(server.account, badge, dec!(1));
    for id in 1..=4u64 {
        b = b.call_method(gate, "mint", manifest_args!(player, "first_grid".to_string(), id));
    }
    t.ledger
        .execute_manifest(b.build(), server.signer())
        .expect_commit_failure_containing_error("MintGate: daily cap reached");
    // The whole transaction reverted: nothing minted, nothing counted.
    assert_eq!(player_nfts(&mut t), dec!(0));
    assert_eq!(status(&mut t).minted_today, 0);
}

#[test]
fn a_recipient_refusing_deposits_aborts_the_mint_without_using_the_cap() {
    let mut t = setup();
    let player = t.player;
    let manifest = ManifestBuilder::new()
        .lock_fee_from_faucet()
        .call_method(player.account, "set_default_deposit_rule", manifest_args!(DefaultDepositRule::Reject))
        .build();
    t.ledger.execute_manifest(manifest, player.signer()).expect_commit_success();

    op_mint(&mut t, "first_grid", 1).expect_commit_failure();
    assert_eq!(player_nfts(&mut t), dec!(0));
    assert_eq!(status(&mut t).minted_today, 0);
}

#[test]
fn recipient_must_be_an_account() {
    let mut t = setup();
    let gate = t.gate;
    server_call(&mut t, "mint", manifest_args!(gate, "first_grid".to_string(), 1u64))
        .expect_commit_failure_containing_error("MintGate: recipient is not an account");
}

#[test]
fn cap_zero_stops_mints_and_cap_is_bounded() {
    let mut t = setup();
    owner_call(&mut t, "set_daily_cap", manifest_args!(0u32)).expect_commit_success();
    op_mint(&mut t, "first_grid", 1).expect_commit_failure_containing_error("MintGate: daily cap reached");
    owner_call(&mut t, "set_daily_cap", manifest_args!(MAX_DAILY_CAP + 1))
        .expect_commit_failure_containing_error("MintGate: daily_cap above MAX_DAILY_CAP");
    owner_call(&mut t, "set_daily_cap", manifest_args!(MAX_DAILY_CAP)).expect_commit_success();
    op_mint(&mut t, "first_grid", 1).expect_commit_success();
}

#[test]
fn allowlist_entries_are_validated() {
    let mut t = setup();
    set_entry(&mut t, "Bad-Key", "common")
        .expect_commit_failure_containing_error("MintGate: key may contain only a-z, 0-9 and _");
    set_entry(&mut t, &"k".repeat(41), "common")
        .expect_commit_failure_containing_error("MintGate: key must be 1-40 characters");
    set_entry(&mut t, "ok_key", "ultra")
        .expect_commit_failure_containing_error("MintGate: unknown rarity");
    owner_call(
        &mut t,
        "set_entry",
        manifest_args!(
            "ok_key".to_string(),
            "Name".to_string(),
            "Desc".to_string(),
            "common".to_string(),
            "http://insecure.example/x.svg".to_string()
        ),
    )
    .expect_commit_failure_containing_error("MintGate: icon_url must be an https URL");

    // A 40-character key is accepted and mints at the largest unlock id (61-character local id).
    let long_key = "k".repeat(40);
    set_entry(&mut t, &long_key, "rare").expect_commit_success();
    op_mint(&mut t, &long_key, u64::MAX).expect_commit_success();
}

#[test]
fn gate_starts_paused() {
    let mut t = setup_unwired();
    set_entry(&mut t, "first_grid", "common").expect_commit_success();
    assert!(status(&mut t).paused);
    op_mint(&mut t, "first_grid", 1).expect_commit_failure_containing_error("MintGate: paused");
}

// ── Instantiate checks ──────────────────────────────────────────────────

#[test]
fn instantiate_rejects_overlapping_badges_and_oversized_cap() {
    let mut t = setup_unwired();
    let package = t.ledger.compile_and_publish(this_package!());
    let (c, o, b, op) = (t.collection, t.owner_badge, t.backup_badge, t.operator_badge);

    let cases: Vec<(ResourceAddress, ResourceAddress, ResourceAddress, ResourceAddress, u32, &str)> = vec![
        (c, o, o, op, 3, "MintGate: owner and backup badges must differ"),
        (c, o, b, o, 3, "MintGate: operator badge must differ"),
        (c, o, b, b, 3, "MintGate: operator badge must differ"),
        (o, c, b, op, 3, "MintGate: collection must be a non-fungible resource"),
        (c, o, b, op, MAX_DAILY_CAP + 1, "MintGate: daily_cap above MAX_DAILY_CAP"),
        // A non-fungible collection also passed as the operator badge.
        (c, o, b, c, 3, "MintGate: the collection cannot also be a badge"),
    ];
    for (collection, owner, backup, operator, cap, needle) in cases {
        let manifest = ManifestBuilder::new()
            .lock_fee_from_faucet()
            .call_function(
                package,
                "MemeGridMintGate",
                "instantiate",
                manifest_args!(collection, owner, backup, operator, cap),
            )
            .build();
        t.ledger
            .execute_manifest(manifest, vec![])
            .expect_commit_failure_containing_error(needle);
    }
}
