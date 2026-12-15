extern crate std;

use super::*;
use soroban_sdk::testutils::{Address as _, Events as _, Ledger as _, MuxedAddress as _};
use soroban_sdk::token::{StellarAssetClient, TokenClient};
use soroban_sdk::{Address, Env, Event, MuxedAddress};
use std::string::ToString;

const UNIT: i128 = 10_000_000; // 7 decimals, like XLM and USDC on Stellar

struct Ctx<'a> {
    vault_id: Address,
    vault: VaultClient<'a>,
    admin: Address,
    operator: Address,
    treasury: Address,
    token_id: Address,
    token: TokenClient<'a>,
    minter: StellarAssetClient<'a>,
}

fn setup(env: &Env) -> Ctx<'_> {
    env.mock_all_auths();
    env.ledger().with_mut(|l| l.timestamp = 1_800_000_000);
    let admin = Address::generate(env);
    let operator = Address::generate(env);
    let treasury = Address::generate(env);
    let token_id = env
        .register_stellar_asset_contract_v2(Address::generate(env))
        .address();
    let vault_id = env.register(Vault, (&admin, &operator, &treasury));
    let minter = StellarAssetClient::new(env, &token_id);
    minter.mint(&vault_id, &(1_000 * UNIT));
    Ctx {
        vault: VaultClient::new(env, &vault_id),
        vault_id,
        admin,
        operator,
        treasury,
        token: TokenClient::new(env, &token_id),
        token_id,
        minter,
    }
}

/// Some other contract to receive refunds at a `W...` address.
fn other_contract(env: &Env) -> Address {
    let a = Address::generate(env);
    env.register(Vault, (&a, &a, &a))
}

fn advance_days(env: &Env, days: u64) {
    env.ledger().with_mut(|l| l.timestamp += days * DAY_SECONDS);
}

// ------------------------------------------------------------ deposits

#[test]
fn payment_to_w_address_credits_the_vault() {
    let env = Env::default();
    let c = setup(&env);
    let payer = Address::generate(&env);
    c.minter.mint(&payer, &(50 * UNIT));

    let deposit_address = MuxedAddress::new(&c.vault_id, 1042);
    assert!(deposit_address.to_strkey().to_string().starts_with('W'));
    assert_eq!(deposit_address.address(), c.vault_id);
    assert_eq!(deposit_address.id(), Some(1042));

    let before = c.vault.balance(&c.token_id);
    c.token.transfer(&payer, &deposit_address, &(50 * UNIT));
    assert_eq!(c.vault.balance(&c.token_id), before + 50 * UNIT);
    assert_eq!(c.token.balance(&payer), 0);
}

// ------------------------------------------------------------ roles

#[test]
fn constructor_sets_roles() {
    let env = Env::default();
    let c = setup(&env);
    assert_eq!(c.vault.admin(), c.admin);
    assert_eq!(c.vault.operator(), c.operator);
    assert_eq!(c.vault.treasury(), c.treasury);
    assert!(!c.vault.paused());
}

#[test]
fn config_calls_require_the_admin() {
    let env = Env::default();
    let c = setup(&env);

    c.vault.set_daily_cap(&c.token_id, &(10 * UNIT));
    assert_eq!(env.auths()[0].0, c.admin);

    c.vault.pause();
    assert_eq!(env.auths()[0].0, c.admin);

    let new_op = Address::generate(&env);
    c.vault.set_operator(&new_op);
    assert_eq!(env.auths()[0].0, c.admin);
    assert_eq!(c.vault.operator(), new_op);
}

#[test]
fn set_admin_needs_both_signatures() {
    let env = Env::default();
    let c = setup(&env);
    let next = Address::generate(&env);
    c.vault.set_admin(&next);
    let signers: std::vec::Vec<Address> = env.auths().iter().map(|(a, _)| a.clone()).collect();
    assert!(signers.contains(&c.admin));
    assert!(signers.contains(&next));
    assert_eq!(c.vault.admin(), next);
}

#[test]
fn negative_cap_rejected() {
    let env = Env::default();
    let c = setup(&env);
    assert_eq!(
        c.vault.try_set_daily_cap(&c.token_id, &-1),
        Err(Ok(Error::InvalidCap))
    );
}

// ------------------------------------------------------------ sweep

#[test]
fn operator_sweep_goes_to_treasury_only() {
    let env = Env::default();
    let c = setup(&env);
    c.vault.sweep(&c.operator, &c.token_id, &(400 * UNIT));
    // auths() and events() describe the last invocation, so check them first.
    assert_eq!(env.auths()[0].0, c.operator);
    let swept = Sweep {
        token: c.token_id.clone(),
        to: c.treasury.clone(),
        amount: 400 * UNIT,
        by: c.operator.clone(),
    };
    assert_eq!(
        env.events().all().filter_by_contract(&c.vault_id),
        [swept.to_xdr(&env, &c.vault_id)]
    );

    assert_eq!(c.token.balance(&c.treasury), 400 * UNIT);
    assert_eq!(c.vault.balance(&c.token_id), 600 * UNIT);
}

#[test]
fn stranger_cannot_move_funds() {
    let env = Env::default();
    let c = setup(&env);
    let stranger = Address::generate(&env);
    let to = MuxedAddress::from(stranger.clone());
    assert_eq!(
        c.vault.try_sweep(&stranger, &c.token_id, &UNIT),
        Err(Ok(Error::NotAuthorized))
    );
    assert_eq!(
        c.vault.try_refund(&stranger, &c.token_id, &to, &UNIT, &1),
        Err(Ok(Error::NotAuthorized))
    );
    assert_eq!(
        c.vault.try_payout(&stranger, &c.token_id, &to, &UNIT, &1),
        Err(Ok(Error::NotAuthorized))
    );
    assert_eq!(c.vault.balance(&c.token_id), 1_000 * UNIT);
}

#[test]
fn zero_and_negative_amounts_rejected() {
    let env = Env::default();
    let c = setup(&env);
    for bad in [0, -UNIT] {
        assert_eq!(
            c.vault.try_sweep(&c.operator, &c.token_id, &bad),
            Err(Ok(Error::InvalidAmount))
        );
    }
}

// ------------------------------------------------------------ refunds and caps

#[test]
fn operator_refund_to_w_address_within_cap() {
    let env = Env::default();
    let c = setup(&env);
    c.vault.set_daily_cap(&c.token_id, &(100 * UNIT));

    let customer_contract = other_contract(&env);
    let to = MuxedAddress::new(&customer_contract, 7);
    c.vault
        .refund(&c.operator, &c.token_id, &to, &(60 * UNIT), &1042);

    let expected = Refund {
        token: c.token_id.clone(),
        reference: 1042,
        to: customer_contract.clone(),
        to_muxed_id: Some(7),
        amount: 60 * UNIT,
        by: c.operator.clone(),
    };
    assert_eq!(
        env.events().all().filter_by_contract(&c.vault_id),
        [expected.to_xdr(&env, &c.vault_id)]
    );

    assert_eq!(c.token.balance(&customer_contract), 60 * UNIT);
    assert_eq!(c.vault.cap_status(&c.token_id).spent_today, 60 * UNIT);
}

#[test]
fn no_cap_means_operator_cannot_send() {
    let env = Env::default();
    let c = setup(&env);
    let to = MuxedAddress::from(Address::generate(&env));
    assert_eq!(
        c.vault.try_refund(&c.operator, &c.token_id, &to, &1, &1),
        Err(Ok(Error::CapExceeded))
    );
}

#[test]
fn cap_is_shared_by_refund_and_payout_and_resets_daily() {
    let env = Env::default();
    let c = setup(&env);
    c.vault.set_daily_cap(&c.token_id, &(100 * UNIT));
    let to = MuxedAddress::from(Address::generate(&env));

    c.vault
        .refund(&c.operator, &c.token_id, &to, &(60 * UNIT), &1);
    assert_eq!(
        c.vault
            .try_payout(&c.operator, &c.token_id, &to, &(41 * UNIT), &2),
        Err(Ok(Error::CapExceeded))
    );
    c.vault
        .payout(&c.operator, &c.token_id, &to, &(40 * UNIT), &2);
    assert_eq!(c.vault.cap_status(&c.token_id).spent_today, 100 * UNIT);

    advance_days(&env, 1);
    assert_eq!(c.vault.cap_status(&c.token_id).spent_today, 0);
    c.vault
        .refund(&c.operator, &c.token_id, &to, &(100 * UNIT), &3);
}

#[test]
fn caps_are_per_token() {
    let env = Env::default();
    let c = setup(&env);
    let other_token = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    StellarAssetClient::new(&env, &other_token).mint(&c.vault_id, &(100 * UNIT));
    c.vault.set_daily_cap(&c.token_id, &(10 * UNIT));
    let to = MuxedAddress::from(Address::generate(&env));

    c.vault
        .refund(&c.operator, &c.token_id, &to, &(10 * UNIT), &1);
    assert_eq!(
        c.vault
            .try_refund(&c.operator, &other_token, &to, &UNIT, &1),
        Err(Ok(Error::CapExceeded))
    );
}

#[test]
fn admin_is_not_capped_and_does_not_use_operator_room() {
    let env = Env::default();
    let c = setup(&env);
    c.vault.set_daily_cap(&c.token_id, &(10 * UNIT));
    let to = MuxedAddress::from(Address::generate(&env));
    c.vault
        .refund(&c.admin, &c.token_id, &to, &(500 * UNIT), &9);
    assert_eq!(c.vault.cap_status(&c.token_id).spent_today, 0);
}

// ------------------------------------------------------------ pause

#[test]
fn pause_freezes_operator_but_admin_can_still_sweep() {
    let env = Env::default();
    let c = setup(&env);
    c.vault.set_daily_cap(&c.token_id, &(100 * UNIT));
    c.vault.pause();
    let to = MuxedAddress::from(Address::generate(&env));

    assert_eq!(
        c.vault.try_sweep(&c.operator, &c.token_id, &UNIT),
        Err(Ok(Error::Paused))
    );
    assert_eq!(
        c.vault.try_refund(&c.operator, &c.token_id, &to, &UNIT, &1),
        Err(Ok(Error::Paused))
    );

    c.vault.sweep(&c.admin, &c.token_id, &(1_000 * UNIT));
    assert_eq!(c.token.balance(&c.treasury), 1_000 * UNIT);

    c.vault.unpause();
    assert!(!c.vault.paused());
}

// ------------------------------------------------------------ property test

/// Small deterministic PRNG so the property test needs no extra crates.
struct Lcg(u64);
impl Lcg {
    fn next(&mut self) -> u64 {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        self.0 >> 33
    }
}

/// Over random sequences of refunds, payouts and day changes, the operator
/// never sends more than the cap in any single day, and every call that
/// would break the cap fails without moving funds.
#[test]
fn property_operator_never_exceeds_daily_cap() {
    for seed in 1..=20u64 {
        let env = Env::default();
        let c = setup(&env);
        c.minter.mint(&c.vault_id, &(1_000_000 * UNIT));
        let cap = 250 * UNIT;
        c.vault.set_daily_cap(&c.token_id, &cap);
        let to = MuxedAddress::new(other_contract(&env), seed);

        let mut rng = Lcg(seed);
        let mut sent_today: i128 = 0;
        for step in 0..120u64 {
            if rng.next().is_multiple_of(10) {
                advance_days(&env, 1 + rng.next() % 2);
                sent_today = 0;
            }
            let amount = 1 + (rng.next() as i128 % (120 * UNIT));
            let before = c.vault.balance(&c.token_id);
            let result = if rng.next().is_multiple_of(2) {
                c.vault
                    .try_refund(&c.operator, &c.token_id, &to, &amount, &step)
            } else {
                c.vault
                    .try_payout(&c.operator, &c.token_id, &to, &amount, &step)
            };
            if sent_today + amount <= cap {
                assert_eq!(result, Ok(Ok(())), "seed {seed} step {step}");
                sent_today += amount;
                assert_eq!(c.vault.balance(&c.token_id), before - amount);
            } else {
                assert_eq!(
                    result,
                    Err(Ok(Error::CapExceeded)),
                    "seed {seed} step {step}"
                );
                assert_eq!(c.vault.balance(&c.token_id), before);
            }
            let status = c.vault.cap_status(&c.token_id);
            assert!(status.spent_today <= cap);
            assert_eq!(status.spent_today, sent_today);
        }
    }
}

// ------------------------------------------------------------ settle (v2)

#[test]
fn settle_is_off_until_a_float_is_set() {
    let env = Env::default();
    let c = setup(&env);
    assert_eq!(c.vault.float(&c.token_id), None);
    assert_eq!(
        c.vault.try_settle(&c.token_id),
        Err(Ok(Error::SettleDisabled))
    );
    assert_eq!(c.token.balance(&c.vault_id), 1_000 * UNIT);
}

#[test]
fn anyone_settles_the_excess_to_the_treasury() {
    let env = Env::default();
    let c = setup(&env);
    c.vault.set_float(&c.token_id, &(300 * UNIT));
    assert_eq!(env.auths()[0].0, c.admin, "only the admin sets the float");

    let moved = c.vault.settle(&c.token_id);
    assert!(env.auths().is_empty(), "settle needs no signature");
    assert_eq!(moved, 700 * UNIT);
    assert_eq!(
        env.events().all().filter_by_contract(&c.vault_id),
        [Settled {
            token: c.token_id.clone(),
            to: c.treasury.clone(),
            amount: 700 * UNIT
        }
        .to_xdr(&env, &c.vault_id)]
    );
    assert_eq!(c.token.balance(&c.vault_id), 300 * UNIT);
    assert_eq!(c.token.balance(&c.treasury), 700 * UNIT);

    // At or below the float: nothing moves.
    assert_eq!(c.vault.settle(&c.token_id), 0);
    assert_eq!(c.token.balance(&c.vault_id), 300 * UNIT);
}

#[test]
fn settle_works_while_paused_and_can_be_turned_off() {
    let env = Env::default();
    let c = setup(&env);
    c.vault.set_float(&c.token_id, &0);
    c.vault.pause();
    assert_eq!(c.vault.settle(&c.token_id), 1_000 * UNIT);

    c.vault.clear_float(&c.token_id);
    assert_eq!(
        c.vault.try_settle(&c.token_id),
        Err(Ok(Error::SettleDisabled))
    );
    assert_eq!(
        c.vault.try_set_float(&c.token_id, &-1),
        Err(Ok(Error::InvalidCap))
    );
}
