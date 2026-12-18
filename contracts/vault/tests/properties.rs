//! Property tests for the vault: random sequences of deposits, refunds,
//! payouts, sweeps, settles, config changes, pauses and time jumps run
//! against the real contract and against a small reference model of its
//! rules. After every step the two must agree on the outcome (success, which
//! error, or a failed token transfer) and on every balance and counter.
//!
//! On top of the model, two safety properties are checked directly:
//! - no token is created or lost: vault + treasury + recipients = everything minted;
//! - on any day, the operator's successful outflows never exceed the largest
//!   cap that was in force that day.
//!
//! `PROPTEST_CASES=5000 cargo test -p waypoint-vault --test properties` runs a longer search.

use std::collections::HashMap;

use proptest::prelude::*;
use soroban_sdk::testutils::{Address as _, Ledger as _, MuxedAddress as _};
use soroban_sdk::token::{StellarAssetClient, TokenClient};
use soroban_sdk::{Address, Env, MuxedAddress};
use waypoint_vault::{CapStatus, Error, Vault, VaultClient, DAY_SECONDS};

const UNIT: i128 = 10_000_000;
const START: u64 = 1_800_000_000;
const INITIAL: i128 = 1_000 * UNIT;

#[derive(Debug, Clone, Copy, PartialEq)]
enum Who {
    Admin,
    Operator,
    Stranger,
}

/// An outflow amount. Besides fixed values, amounts relative to the current
/// state hit the boundaries (exactly the cap left, one more, one less) that
/// random numbers would almost never land on.
#[derive(Debug, Clone, Copy)]
enum Amount {
    Fixed(i128),
    /// What the operator may still send today, plus this.
    CapLeft(i128),
    /// The vault's whole balance, plus this.
    Balance(i128),
}

#[derive(Debug, Clone)]
enum Op {
    /// A customer pays `amount` to the deposit address `W[vault, id]`.
    Deposit {
        amount: i128,
        id: u64,
    },
    Refund {
        who: Who,
        amount: Amount,
        to: usize,
    },
    Payout {
        who: Who,
        amount: Amount,
        to: usize,
    },
    Sweep {
        who: Who,
        amount: Amount,
    },
    Settle,
    SetCap(i128),
    SetFloat(i128),
    ClearFloat,
    Pause,
    Unpause,
    Wait(u64),
}

/// What a call should do: succeed, fail with a vault error, or fail inside
/// the token transfer (not enough balance), which rolls the whole call back.
#[derive(Debug, PartialEq)]
enum Outcome {
    Ok,
    Err(Error),
    TransferFails,
}

fn outcome<T, C, I>(r: Result<Result<T, C>, Result<Error, I>>) -> Outcome {
    match r {
        Ok(_) => Outcome::Ok,
        Err(Ok(e)) => Outcome::Err(e),
        Err(Err(_)) => Outcome::TransferFails,
    }
}

// ---------------------------------------------------------------- strategies

fn amount() -> impl Strategy<Value = Amount> {
    prop_oneof![
        8 => (1..=400 * UNIT).prop_map(Amount::Fixed),
        1 => Just(Amount::Fixed(0)),
        1 => (-UNIT..0).prop_map(Amount::Fixed),
        1 => Just(Amount::Fixed(i128::MAX)),
        4 => (-1i128..=1).prop_map(Amount::CapLeft),
        2 => (-1i128..=1).prop_map(Amount::Balance),
    ]
}

fn limit() -> impl Strategy<Value = i128> {
    prop_oneof![
        6 => 0..=600 * UNIT,
        1 => Just(i128::MAX),
        1 => -UNIT..0,
    ]
}

fn who() -> impl Strategy<Value = Who> {
    prop_oneof![4 => Just(Who::Operator), 2 => Just(Who::Admin), 1 => Just(Who::Stranger)]
}

fn op() -> impl Strategy<Value = Op> {
    prop_oneof![
        4 => (1..=300 * UNIT, any::<u64>()).prop_map(|(amount, id)| Op::Deposit { amount, id }),
        5 => (who(), amount(), 0..2usize).prop_map(|(who, amount, to)| Op::Refund { who, amount, to }),
        3 => (who(), amount(), 0..2usize).prop_map(|(who, amount, to)| Op::Payout { who, amount, to }),
        2 => (who(), amount()).prop_map(|(who, amount)| Op::Sweep { who, amount }),
        2 => Just(Op::Settle),
        2 => limit().prop_map(Op::SetCap),
        1 => limit().prop_map(Op::SetFloat),
        1 => Just(Op::ClearFloat),
        1 => Just(Op::Pause),
        1 => Just(Op::Unpause),
        // Mostly small steps, sometimes across one or two day boundaries.
        2 => prop_oneof![3 => 0..3_600u64, 1 => 0..=2 * DAY_SECONDS].prop_map(Op::Wait),
    ]
}

// ---------------------------------------------------------------- model

/// The vault's rules, written out plainly.
struct Model {
    vault: i128,
    treasury: i128,
    recipients: [i128; 2],
    minted: i128,
    cap: i128,
    /// (day, operator outflow that day), like the contract's `Spent` entry.
    spent: (u64, i128),
    paused: bool,
    float: Option<i128>,
    now: u64,
}

impl Model {
    fn today(&self) -> u64 {
        self.now / DAY_SECONDS
    }

    fn resolve(&self, amount: Amount) -> i128 {
        match amount {
            Amount::Fixed(a) => a,
            Amount::CapLeft(d) => (self.cap - self.spent_today()).saturating_add(d),
            Amount::Balance(d) => self.vault.saturating_add(d),
        }
    }

    fn spent_today(&self) -> i128 {
        if self.spent.0 == self.today() {
            self.spent.1
        } else {
            0
        }
    }

    /// Role check shared by sweep, refund and payout.
    fn authorize(&self, who: Who) -> Result<(), Outcome> {
        match who {
            Who::Stranger => Err(Outcome::Err(Error::NotAuthorized)),
            Who::Operator if self.paused => Err(Outcome::Err(Error::Paused)),
            _ => Ok(()),
        }
    }

    fn send_out(&mut self, who: Who, amount: i128, to: usize) -> Outcome {
        if let Err(o) = self.authorize(who) {
            return o;
        }
        if amount <= 0 {
            return Outcome::Err(Error::InvalidAmount);
        }
        let mut spent = None;
        if who == Who::Operator {
            match self.spent_today().checked_add(amount) {
                Some(s) if s <= self.cap => spent = Some(s),
                _ => return Outcome::Err(Error::CapExceeded),
            }
        }
        if amount > self.vault {
            return Outcome::TransferFails; // rolled back: the cap is not used up
        }
        if let Some(s) = spent {
            self.spent = (self.today(), s);
        }
        self.vault -= amount;
        self.recipients[to] += amount;
        Outcome::Ok
    }

    fn sweep(&mut self, who: Who, amount: i128) -> Outcome {
        if let Err(o) = self.authorize(who) {
            return o;
        }
        if amount <= 0 {
            return Outcome::Err(Error::InvalidAmount);
        }
        if amount > self.vault {
            return Outcome::TransferFails;
        }
        self.vault -= amount;
        self.treasury += amount;
        Outcome::Ok
    }

    fn settle(&mut self) -> (Outcome, i128) {
        let Some(float) = self.float else {
            return (Outcome::Err(Error::SettleDisabled), 0);
        };
        let excess = self.vault - float;
        if excess <= 0 {
            return (Outcome::Ok, 0);
        }
        self.vault = float;
        self.treasury += excess;
        (Outcome::Ok, excess)
    }

    fn set_limit(value: i128, slot: &mut Option<i128>) -> Outcome {
        if value < 0 {
            return Outcome::Err(Error::InvalidCap);
        }
        *slot = Some(value);
        Outcome::Ok
    }
}

// ---------------------------------------------------------------- the run

fn run(ops: Vec<Op>) {
    let env = Env::default();
    env.mock_all_auths();
    env.cost_estimate().budget().reset_unlimited();
    env.ledger().with_mut(|l| l.timestamp = START);

    let admin = Address::generate(&env);
    let operator = Address::generate(&env);
    let treasury = Address::generate(&env);
    let stranger = Address::generate(&env);
    let payer = Address::generate(&env);
    let token_id = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    let vault_id = env.register(Vault, (&admin, &operator, &treasury));
    let vault = VaultClient::new(&env, &vault_id);
    let token = TokenClient::new(&env, &token_id);
    let minter = StellarAssetClient::new(&env, &token_id);
    minter.mint(&vault_id, &INITIAL);

    // One recipient at a plain address, one at another contract's W… address.
    let person = Address::generate(&env);
    let exchange = env.register(Vault, (&stranger, &stranger, &stranger));
    let holders = [person.clone(), exchange.clone()];
    let destinations = [MuxedAddress::from(person), MuxedAddress::new(&exchange, 77)];

    let caller = |w: Who| match w {
        Who::Admin => admin.clone(),
        Who::Operator => operator.clone(),
        Who::Stranger => stranger.clone(),
    };

    let mut m = Model {
        vault: INITIAL,
        treasury: 0,
        recipients: [0, 0],
        minted: INITIAL,
        cap: 0,
        spent: (0, 0),
        paused: false,
        float: None,
        now: START,
    };
    let mut cap_slot = Some(0);
    // Safety bookkeeping, kept apart from the model: per day, what the
    // operator really sent and the largest cap in force.
    let mut operator_out: HashMap<u64, i128> = HashMap::new();
    let mut max_cap: HashMap<u64, i128> = HashMap::new();

    for (step, op) in ops.into_iter().enumerate() {
        let day = m.today();
        max_cap
            .entry(day)
            .and_modify(|c| *c = (*c).max(m.cap))
            .or_insert(m.cap);

        let (expected, actual) = match op.clone() {
            Op::Deposit { amount, id } => {
                minter.mint(&payer, &amount);
                token.transfer(&payer, MuxedAddress::new(&vault_id, id), &amount);
                m.minted += amount;
                m.vault += amount;
                (Outcome::Ok, Outcome::Ok)
            }
            Op::Refund { who, amount, to } | Op::Payout { who, amount, to } => {
                let amount = m.resolve(amount);
                let is_refund = matches!(op, Op::Refund { .. });
                let expected = m.send_out(who, amount, to);
                let (c, d) = (caller(who), &destinations[to]);
                let actual = if is_refund {
                    outcome(vault.try_refund(&c, &token_id, d, &amount, &(step as u64)))
                } else {
                    outcome(vault.try_payout(&c, &token_id, d, &amount, &(step as u64)))
                };
                if who == Who::Operator && actual == Outcome::Ok {
                    *operator_out.entry(day).or_insert(0) += amount;
                }
                (expected, actual)
            }
            Op::Sweep { who, amount } => {
                let amount = m.resolve(amount);
                (
                    m.sweep(who, amount),
                    outcome(vault.try_sweep(&caller(who), &token_id, &amount)),
                )
            }
            Op::Settle => {
                let (expected, moved) = m.settle();
                let r = vault.try_settle(&token_id);
                if let Ok(Ok(got)) = &r {
                    assert_eq!(*got, moved, "step {step}: settle moved a different amount");
                }
                (expected, outcome(r))
            }
            Op::SetCap(cap) => {
                let expected = Model::set_limit(cap, &mut cap_slot);
                m.cap = cap_slot.unwrap();
                (expected, outcome(vault.try_set_daily_cap(&token_id, &cap)))
            }
            Op::SetFloat(float) => {
                let mut slot = m.float;
                let expected = Model::set_limit(float, &mut slot);
                m.float = slot;
                (expected, outcome(vault.try_set_float(&token_id, &float)))
            }
            // These can't fail for the admin; a failure would panic the test.
            Op::ClearFloat => {
                m.float = None;
                vault.clear_float(&token_id);
                (Outcome::Ok, Outcome::Ok)
            }
            Op::Pause | Op::Unpause => {
                m.paused = matches!(op, Op::Pause);
                if m.paused {
                    vault.pause()
                } else {
                    vault.unpause()
                }
                (Outcome::Ok, Outcome::Ok)
            }
            Op::Wait(seconds) => {
                m.now += seconds;
                env.ledger().with_mut(|l| l.timestamp = m.now);
                (Outcome::Ok, Outcome::Ok)
            }
        };
        assert_eq!(actual, expected, "step {step}: {op:?}");

        // The contract's state matches the model after every step.
        assert_eq!(
            token.balance(&vault_id),
            m.vault,
            "step {step}: vault balance after {op:?}"
        );
        assert_eq!(
            token.balance(&treasury),
            m.treasury,
            "step {step}: treasury after {op:?}"
        );
        for (holder, expected) in holders.iter().zip(m.recipients) {
            assert_eq!(
                token.balance(holder),
                expected,
                "step {step}: recipient after {op:?}"
            );
        }
        assert_eq!(
            vault.cap_status(&token_id),
            CapStatus {
                cap: m.cap,
                spent_today: m.spent_today(),
                day: m.today()
            },
            "step {step}: cap status after {op:?}"
        );
        assert_eq!(vault.paused(), m.paused);
        assert_eq!(vault.float(&token_id), m.float);

        // No token created or lost.
        assert_eq!(
            m.vault + m.treasury + m.recipients.iter().sum::<i128>(),
            m.minted
        );
        // The operator stayed within the cap on every day so far.
        for (d, out) in &operator_out {
            assert!(
                *out <= max_cap[d],
                "day {d}: operator sent {out}, cap was at most {}",
                max_cap[d]
            );
        }
    }
}

proptest! {
    #[test]
    fn vault_matches_its_model(ops in prop::collection::vec(op(), 1..60)) {
        run(ops);
    }
}

/// The sequences above rarely reach some edges; pin them down explicitly.
#[test]
fn model_edges() {
    // The cap is used exactly, a failed transfer does not use it up, and the
    // count starts again the next day.
    run(vec![
        Op::SetCap(100 * UNIT),
        Op::Refund {
            who: Who::Operator,
            amount: Amount::Fixed(60 * UNIT),
            to: 1,
        },
        Op::Payout {
            who: Who::Operator,
            amount: Amount::Fixed(40 * UNIT),
            to: 0,
        },
        Op::Refund {
            who: Who::Operator,
            amount: Amount::Fixed(1),
            to: 0,
        },
        Op::Sweep {
            who: Who::Admin,
            amount: Amount::Fixed(899 * UNIT),
        },
        Op::SetCap(i128::MAX),
        Op::Refund {
            who: Who::Operator,
            amount: Amount::Fixed(2 * UNIT),
            to: 0,
        },
        Op::Wait(DAY_SECONDS),
        Op::Refund {
            who: Who::Operator,
            amount: Amount::Fixed(UNIT),
            to: 1,
        },
        // Overflowing the day's total is a cap error, not a wrap-around.
        Op::Refund {
            who: Who::Operator,
            amount: Amount::Fixed(i128::MAX),
            to: 1,
        },
        // Paused: the operator is out, settle and the admin still work.
        Op::Pause,
        Op::Refund {
            who: Who::Operator,
            amount: Amount::Fixed(1),
            to: 0,
        },
        Op::Deposit {
            amount: 50 * UNIT,
            id: u64::MAX,
        },
        Op::SetFloat(10 * UNIT),
        Op::Settle,
        Op::Settle,
        Op::Sweep {
            who: Who::Admin,
            amount: Amount::Fixed(10 * UNIT),
        },
        Op::ClearFloat,
        Op::Settle,
    ]);
}
