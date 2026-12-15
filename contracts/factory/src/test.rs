extern crate std;

use super::*;
use soroban_sdk::testutils::{Address as _, Events as _, Ledger as _, MuxedAddress as _};
use soroban_sdk::token::{StellarAssetClient, TokenClient};
use soroban_sdk::{Address, Env, Event, IntoVal, MuxedAddress};
use waypoint_vault::{Vault, VaultClient};

const DELAY: u64 = 3_600;
/// Version of the vault code in this repo, and of the stand-in next release.
const CURRENT: u32 = waypoint_vault::VERSION;
const NEXT: u32 = waypoint_vault::VERSION + 1;
const UNIT: i128 = 10_000_000;

/// Stand-in for the next vault release: only answers `version()`, which is
/// enough to see which code each vault runs.
mod next {
    use soroban_sdk::{contract, contractimpl, Address, Env};

    #[contract]
    pub struct NextVault;

    #[contractimpl]
    impl NextVault {
        pub fn __constructor(_env: Env, _admin: Address, _operator: Address, _treasury: Address) {}

        pub fn version(_env: Env) -> u32 {
            super::NEXT
        }
    }
}
use next::NextVault;

struct Ctx<'a> {
    factory_id: Address,
    factory: FactoryClient<'a>,
    platform: Address,
    v1: BytesN<32>,
    v2: BytesN<32>,
}

fn setup(env: &Env) -> Ctx<'_> {
    env.mock_all_auths();
    env.ledger().with_mut(|l| l.timestamp = 1_800_000_000);
    let v1 = env.upload(Vault);
    let v2 = env.upload(NextVault);
    let platform = Address::generate(env);
    let factory_id = env.register(Factory, (&platform, &v1, DELAY));
    Ctx {
        factory: FactoryClient::new(env, &factory_id),
        factory_id,
        platform,
        v1,
        v2,
    }
}

fn salt(env: &Env, n: u8) -> BytesN<32> {
    BytesN::from_array(env, &[n; 32])
}

/// A merchant's vault: (vault address, merchant admin).
fn merchant_vault(env: &Env, c: &Ctx, n: u8) -> (Address, Address) {
    let admin = Address::generate(env);
    let ops = Address::generate(env);
    let vault = c.factory.create_vault(&admin, &ops, &ops, &salt(env, n));
    (vault, admin)
}

fn version(env: &Env, vault: &Address) -> u32 {
    env.invoke_contract(
        vault,
        &soroban_sdk::Symbol::new(env, "version"),
        soroban_sdk::vec![env],
    )
}

fn past_timelock(env: &Env) {
    env.ledger().with_mut(|l| l.timestamp += DELAY);
}

// ------------------------------------------------------------ creating vaults

#[test]
fn created_vault_works_and_follows_the_fleet_code() {
    let env = Env::default();
    let c = setup(&env);
    let admin = Address::generate(&env);
    let operator = Address::generate(&env);
    let treasury = Address::generate(&env);

    let expected = c.factory.vault_address(&admin, &salt(&env, 1));
    let vault_id = c
        .factory
        .create_vault(&admin, &operator, &treasury, &salt(&env, 1));
    assert_eq!(vault_id, expected);
    assert_eq!(
        env.auths()[0].0,
        admin,
        "the merchant's admin signs for their own vault"
    );

    let vault = VaultClient::new(&env, &vault_id);
    assert_eq!(vault.admin(), admin);
    assert_eq!(vault.operator(), operator);
    assert_eq!(vault.treasury(), treasury);
    assert_eq!(vault.version(), CURRENT);
    assert_eq!(c.factory.vault_count(), 1);
    assert_eq!(c.factory.vault_wasm(), c.v1);

    // A W... deposit address of a fleet vault works like any other.
    let token_id = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    let payer = Address::generate(&env);
    StellarAssetClient::new(&env, &token_id).mint(&payer, &(5 * UNIT));
    TokenClient::new(&env, &token_id).transfer(
        &payer,
        MuxedAddress::new(&vault_id, 7),
        &(5 * UNIT),
    );
    assert_eq!(vault.balance(&token_id), 5 * UNIT);
}

#[test]
fn vault_created_event() {
    let env = Env::default();
    let c = setup(&env);
    let (vault, admin) = merchant_vault(&env, &c, 3);
    assert_eq!(
        env.events().all().filter_by_contract(&c.factory_id),
        [VaultCreated { vault, admin }.to_xdr(&env, &c.factory_id)]
    );
}

#[test]
fn merchant_key_is_part_of_the_vault_address() {
    let env = Env::default();
    let c = setup(&env);
    let a = Address::generate(&env);
    let b = Address::generate(&env);
    // Same salt, different merchants: different addresses, so nobody can
    // front-run a merchant's vault address with their own deployment.
    assert_ne!(
        c.factory.vault_address(&a, &salt(&env, 9)),
        c.factory.vault_address(&b, &salt(&env, 9))
    );
}

// ------------------------------------------------------------ fleet upgrades

#[test]
fn one_upgrade_moves_every_vault_after_the_timelock() {
    let env = Env::default();
    let c = setup(&env);
    let vaults: std::vec::Vec<Address> = (0..3).map(|n| merchant_vault(&env, &c, n).0).collect();
    assert!(vaults.iter().all(|v| version(&env, v) == CURRENT));

    let eta = c.factory.propose_upgrade(&c.v2);
    assert_eq!(eta, 1_800_000_000 + DELAY);
    assert_eq!(
        c.factory.pending_upgrade(),
        Some(PendingUpgrade {
            wasm_hash: c.v2.clone(),
            eta
        })
    );

    // Too early: nothing changes.
    assert_eq!(
        c.factory.try_apply_upgrade(),
        Err(Ok(Error::UpgradeNotReady))
    );
    assert!(vaults.iter().all(|v| version(&env, v) == CURRENT));

    past_timelock(&env);
    c.factory.apply_upgrade();
    assert_eq!(
        env.events().all().filter_by_contract(&c.factory_id),
        [UpgradeApplied {
            from: c.v1.clone(),
            to: c.v2.clone()
        }
        .to_xdr(&env, &c.factory_id)]
    );
    assert!(
        vaults.iter().all(|v| version(&env, v) == NEXT),
        "all vaults upgraded together"
    );
    assert_eq!(c.factory.vault_wasm(), c.v2);
    assert_eq!(c.factory.pending_upgrade(), None);

    // Vaults created after the upgrade get the new code too.
    let (later, _) = merchant_vault(&env, &c, 9);
    assert_eq!(version(&env, &later), NEXT);
}

#[test]
fn anyone_can_apply_but_only_the_platform_proposes() {
    let env = Env::default();
    let c = setup(&env);
    c.factory.propose_upgrade(&c.v2);
    assert_eq!(
        env.auths()[0].1.function,
        soroban_sdk::testutils::AuthorizedFunction::Contract((
            c.factory_id.clone(),
            soroban_sdk::Symbol::new(&env, "propose_upgrade"),
            (c.v2.clone(),).into_val(&env),
        ))
    );
    assert_eq!(env.auths()[0].0, c.platform);

    past_timelock(&env);
    c.factory.apply_upgrade();
    assert!(
        env.auths().is_empty(),
        "applying needs no signature once the timelock passed"
    );
}

#[test]
fn pinned_vault_opts_out_and_can_rejoin() {
    let env = Env::default();
    let c = setup(&env);
    let (stays, _) = merchant_vault(&env, &c, 1);
    let (opts_out, admin) = merchant_vault(&env, &c, 2);

    c.factory.propose_upgrade(&c.v2);
    // The merchant sees the proposal and pins the code they run today.
    VaultClient::new(&env, &opts_out).pin(&c.v1);
    assert_eq!(env.auths()[0].0, admin);

    past_timelock(&env);
    c.factory.apply_upgrade();
    assert_eq!(version(&env, &stays), NEXT);
    assert_eq!(
        version(&env, &opts_out),
        CURRENT,
        "pinned vault keeps its code"
    );
    // Its data is untouched.
    assert_eq!(VaultClient::new(&env, &opts_out).admin(), admin);

    // Later the merchant rejoins the fleet.
    VaultClient::new(&env, &opts_out)
        .follow_fleet(&c.factory_id, &String::from_str(&env, VAULT_TAG));
    assert_eq!(version(&env, &opts_out), NEXT);
}

#[test]
fn proposal_can_be_cancelled_or_replaced() {
    let env = Env::default();
    let c = setup(&env);
    let (vault, _) = merchant_vault(&env, &c, 1);

    assert_eq!(
        c.factory.try_cancel_upgrade(),
        Err(Ok(Error::NoPendingUpgrade))
    );
    assert_eq!(
        c.factory.try_apply_upgrade(),
        Err(Ok(Error::NoPendingUpgrade))
    );
    assert_eq!(
        c.factory.try_propose_upgrade(&c.v1),
        Err(Ok(Error::AlreadyCurrent))
    );

    c.factory.propose_upgrade(&c.v2);
    c.factory.cancel_upgrade();
    past_timelock(&env);
    assert_eq!(
        c.factory.try_apply_upgrade(),
        Err(Ok(Error::NoPendingUpgrade))
    );
    assert_eq!(version(&env, &vault), CURRENT);

    // A new proposal restarts the clock.
    let first = c.factory.propose_upgrade(&c.v2);
    env.ledger().with_mut(|l| l.timestamp += DELAY / 2);
    let second = c.factory.propose_upgrade(&c.v2);
    assert_eq!(second, first + DELAY / 2);
    env.ledger().with_mut(|l| l.timestamp += DELAY / 2);
    assert_eq!(
        c.factory.try_apply_upgrade(),
        Err(Ok(Error::UpgradeNotReady))
    );
}

#[test]
fn set_admin_needs_both_signatures() {
    let env = Env::default();
    let c = setup(&env);
    let next_admin = Address::generate(&env);
    c.factory.set_admin(&next_admin);
    let signers: std::vec::Vec<Address> = env.auths().iter().map(|a| a.0.clone()).collect();
    assert_eq!(signers, [c.platform.clone(), next_admin.clone()]);
    assert_eq!(c.factory.admin(), next_admin);
}

#[test]
#[should_panic]
fn strangers_cannot_propose() {
    let env = Env::default();
    let c = setup(&env);
    env.set_auths(&[]); // stop mocking: real signatures required
    c.factory.propose_upgrade(&c.v2);
}
