//! Property tests for fleet upgrades: random sequences of proposals,
//! cancellations, applies, time jumps, new merchant vaults, pins and rejoins
//! run against the real factory and a reference model. After every step the
//! fleet code, the pending proposal and the code each vault runs must match.
//!
//! Checked directly, apart from the model:
//! - the fleet's code only changes through `apply_upgrade`, and only once the
//!   applied proposal is at least the timelock old;
//! - a vault's code only changes when the fleet upgrades and the vault
//!   follows it, or when that vault's own admin pins it or rejoins the fleet.
//!
//! `PROPTEST_CASES=5000 cargo test -p waypoint-factory --test properties` runs a longer search.

use proptest::prelude::*;
use soroban_sdk::testutils::{Address as _, Ledger as _};
use soroban_sdk::{Address, BytesN, Env, IntoVal, String, Symbol};
use waypoint_factory::{Error, Factory, FactoryClient, PendingUpgrade, VAULT_TAG};
use waypoint_vault::{Vault, VERSION};

const DELAY: u64 = 3_600;
const MAX_VAULTS: usize = 5;

/// Stand-ins for the next two vault releases. Like a real release they keep
/// the vault's storage layout (the role entries) and its opt-out functions;
/// `version()` tells them apart.
macro_rules! stand_in {
    ($module:ident, $name:ident, $version:expr) => {
        mod $module {
            use soroban_sdk::{
                contract, contractimpl, contracttype, Address, BytesN, ContractExecutable,
                ContractExecutableRef, Env, String,
            };

            /// The same keys as the vault's own `DataKey`, so switching code keeps the roles.
            #[contracttype]
            enum DataKey {
                Admin,
                Operator,
                Treasury,
                Paused,
            }

            #[contract]
            pub struct $name;

            #[contractimpl]
            impl $name {
                pub fn __constructor(
                    env: Env,
                    admin: Address,
                    operator: Address,
                    treasury: Address,
                ) {
                    let s = env.storage().instance();
                    s.set(&DataKey::Admin, &admin);
                    s.set(&DataKey::Operator, &operator);
                    s.set(&DataKey::Treasury, &treasury);
                    s.set(&DataKey::Paused, &false);
                }

                pub fn version(_env: Env) -> u32 {
                    $version
                }

                pub fn pin(env: Env, wasm_hash: BytesN<32>) {
                    env.deployer()
                        .update_current_contract(ContractExecutable::Wasm(wasm_hash));
                }

                pub fn follow_fleet(env: Env, owner: Address, tag: String) {
                    env.deployer()
                        .update_current_contract(ContractExecutable::ExternalRef(
                            ContractExecutableRef { owner, tag },
                        ));
                }
            }
        }
    };
}
stand_in!(next_a, NextA, waypoint_vault::VERSION + 1);
stand_in!(next_b, NextB, waypoint_vault::VERSION + 2);

#[derive(Debug, Clone)]
enum Op {
    /// The platform proposes code 0, 1 or 2.
    Propose(usize),
    Cancel,
    /// Anyone applies the pending upgrade.
    Apply,
    Wait(u64),
    /// A new merchant creates a vault.
    Create,
    /// A merchant pins their vault (index into the vaults so far) to code 0, 1 or 2.
    Pin(prop::sample::Index, usize),
    /// A merchant puts their vault back on the fleet.
    Rejoin(prop::sample::Index),
}

#[derive(Debug, PartialEq)]
enum Outcome {
    Ok,
    Err(Error),
}

fn outcome<T, C, I>(r: Result<Result<T, C>, Result<Error, I>>) -> Outcome {
    match r {
        Ok(_) => Outcome::Ok,
        Err(Ok(e)) => Outcome::Err(e),
        Err(Err(_)) => panic!("unexpected host error"),
    }
}

fn op() -> impl Strategy<Value = Op> {
    prop_oneof![
        3 => (0..3usize).prop_map(Op::Propose),
        1 => Just(Op::Cancel),
        3 => Just(Op::Apply),
        3 => prop_oneof![2 => 0..DELAY, 1 => DELAY - 1..=DELAY + 1, 1 => 0..=3 * DELAY].prop_map(Op::Wait),
        2 => Just(Op::Create),
        2 => (any::<prop::sample::Index>(), 0..3usize).prop_map(|(i, c)| Op::Pin(i, c)),
        1 => any::<prop::sample::Index>().prop_map(Op::Rejoin),
    ]
}

/// The factory's rules, written out plainly. Code is an index: 0 = this
/// repo's vault, 1 and 2 = the stand-ins.
struct Model {
    fleet: usize,
    /// (code, eta, proposed at)
    pending: Option<(usize, u64, u64)>,
    now: u64,
    /// Per vault: the code it is pinned to, or None if it follows the fleet.
    vaults: Vec<Option<usize>>,
}

impl Model {
    fn code_of(&self, vault: usize) -> usize {
        self.vaults[vault].unwrap_or(self.fleet)
    }
}

fn run(ops: Vec<Op>) {
    let env = Env::default();
    env.mock_all_auths();
    env.cost_estimate().budget().reset_unlimited();
    let start = 1_800_000_000;
    env.ledger().with_mut(|l| l.timestamp = start);

    let codes = [
        env.upload(Vault),
        env.upload(next_a::NextA),
        env.upload(next_b::NextB),
    ];
    let versions = [VERSION, VERSION + 1, VERSION + 2];
    let platform = Address::generate(&env);
    let factory_id = env.register(Factory, (&platform, &codes[0], DELAY));
    let factory = FactoryClient::new(&env, &factory_id);
    let tag = String::from_str(&env, VAULT_TAG);

    let mut m = Model {
        fleet: 0,
        pending: None,
        now: start,
        vaults: Vec::new(),
    };
    // When the proposal now pending was made, from the factory's own answers
    // (kept apart from the model).
    let mut proposed_at: Option<u64> = None;
    let mut vaults: Vec<Address> = Vec::new();
    let version = |vault: &Address| -> u32 {
        env.invoke_contract(
            vault,
            &Symbol::new(&env, "version"),
            soroban_sdk::vec![&env],
        )
    };

    for (step, op) in ops.into_iter().enumerate() {
        let before: Vec<u32> = vaults.iter().map(version).collect();
        let fleet_before = m.fleet;
        let code_before = factory.vault_wasm();
        // Which vault, if any, its own admin changes in this step.
        let mut touched: Option<usize> = None;

        let (expected, actual) = match op.clone() {
            Op::Propose(code) => {
                let expected = if code == m.fleet {
                    Outcome::Err(Error::AlreadyCurrent)
                } else {
                    m.pending = Some((code, m.now + DELAY, m.now));
                    Outcome::Ok
                };
                let r = factory.try_propose_upgrade(&codes[code]);
                if let Ok(Ok(eta)) = &r {
                    assert_eq!(*eta, m.now + DELAY, "step {step}: eta");
                    proposed_at = Some(m.now);
                }
                (expected, outcome(r))
            }
            Op::Cancel => {
                let expected = match m.pending.take() {
                    Some(_) => Outcome::Ok,
                    None => Outcome::Err(Error::NoPendingUpgrade),
                };
                let r = outcome(factory.try_cancel_upgrade());
                if r == Outcome::Ok {
                    proposed_at = None;
                }
                (expected, r)
            }
            Op::Apply => {
                let expected = match m.pending {
                    None => Outcome::Err(Error::NoPendingUpgrade),
                    Some((_, eta, _)) if m.now < eta => Outcome::Err(Error::UpgradeNotReady),
                    Some((code, _, _)) => {
                        m.fleet = code;
                        m.pending = None;
                        Outcome::Ok
                    }
                };
                (expected, outcome(factory.try_apply_upgrade()))
            }
            Op::Wait(seconds) => {
                m.now += seconds;
                env.ledger().with_mut(|l| l.timestamp = m.now);
                (Outcome::Ok, Outcome::Ok)
            }
            Op::Create => {
                if vaults.len() < MAX_VAULTS {
                    let admin = Address::generate(&env);
                    let salt = BytesN::from_array(&env, &[vaults.len() as u8; 32]);
                    vaults.push(factory.create_vault(&admin, &admin, &admin, &salt));
                    m.vaults.push(None);
                }
                (Outcome::Ok, Outcome::Ok)
            }
            Op::Pin(i, code) => {
                if !vaults.is_empty() {
                    let v = i.index(vaults.len());
                    env.invoke_contract::<()>(
                        &vaults[v],
                        &Symbol::new(&env, "pin"),
                        soroban_sdk::vec![&env, codes[code].into_val(&env)],
                    );
                    m.vaults[v] = Some(code);
                    touched = Some(v);
                }
                (Outcome::Ok, Outcome::Ok)
            }
            Op::Rejoin(i) => {
                if !vaults.is_empty() {
                    let v = i.index(vaults.len());
                    env.invoke_contract::<()>(
                        &vaults[v],
                        &Symbol::new(&env, "follow_fleet"),
                        soroban_sdk::vec![&env, factory_id.into_val(&env), tag.into_val(&env)],
                    );
                    m.vaults[v] = None;
                    touched = Some(v);
                }
                (Outcome::Ok, Outcome::Ok)
            }
        };
        assert_eq!(actual, expected, "step {step}: {op:?}");

        // The factory and every vault match the model.
        assert_eq!(
            factory.vault_wasm(),
            codes[m.fleet],
            "step {step}: fleet code after {op:?}"
        );
        assert_eq!(
            factory.pending_upgrade(),
            m.pending.map(|(code, eta, _)| PendingUpgrade {
                wasm_hash: codes[code].clone(),
                eta
            }),
            "step {step}: pending upgrade after {op:?}"
        );
        assert_eq!(factory.vault_count() as usize, vaults.len());
        let after: Vec<u32> = vaults.iter().map(version).collect();
        for (v, got) in after.iter().enumerate() {
            assert_eq!(
                *got,
                versions[m.code_of(v)],
                "step {step}: vault {v} code after {op:?}"
            );
        }

        // The timelock: the fleet's code only moves on an apply of a proposal at least DELAY old.
        if factory.vault_wasm() != code_before {
            assert!(
                matches!(op, Op::Apply),
                "step {step}: fleet code changed on {op:?}"
            );
            let age = m.now - proposed_at.take().expect("applied without a proposal");
            assert!(
                age >= DELAY,
                "step {step}: applied a proposal only {age}s old"
            );
        }
        // A vault's code only changes with the fleet (if it follows it) or by its own admin.
        for (v, (old, new)) in before.iter().zip(&after).enumerate() {
            if old != new {
                let with_fleet = m.fleet != fleet_before && m.vaults[v].is_none();
                assert!(
                    with_fleet || touched == Some(v),
                    "step {step}: vault {v} changed on {op:?}"
                );
            }
        }
    }
}

/// The edges of the timelock, explicitly.
#[test]
fn timelock_boundary() {
    run(vec![
        Op::Create,
        Op::Propose(1),
        Op::Wait(DELAY - 1),
        Op::Apply, // one second early: refused
        Op::Wait(1),
        Op::Propose(2), // a new proposal restarts the clock
        Op::Apply,
        Op::Wait(DELAY),
        Op::Apply,
        Op::Propose(2), // already the fleet's code
        Op::Apply,      // nothing pending
        Op::Cancel,     // nothing pending
    ]);
}

proptest! {
    #[test]
    fn fleet_matches_its_model(ops in prop::collection::vec(op(), 1..50)) {
        run(ops);
    }
}
