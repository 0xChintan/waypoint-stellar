#![no_std]
//! # Waypoint vault
//!
//! One contract, unlimited deposit addresses.
//!
//! Since Protocol 30 (CAP-84), a *muxed contract address* (`W...`) is this
//! contract's address plus a 64-bit id. Customers pay with the Stellar Asset
//! Contract's `transfer(from, to: W..., amount)`. The token credits **this
//! contract's** balance and emits the id in the event's `to_muxed_id`
//! field, which Waypoint's indexer uses to match the payment to an invoice
//! or customer. A token transfer never invokes this contract, so matching a
//! payment to a customer happens off-chain, the same way exchanges handle
//! `M...` addresses today.
//!
//! This contract controls how money **leaves**:
//! - `sweep` only ever pays the treasury, so a leaked operator key cannot send
//!   funds anywhere else.
//! - `refund` / `payout` by the operator are limited by a per-token daily cap.
//!   They accept any destination, including `M...` and `W...` addresses.
//! - The admin (cold key) is not capped, can pause the operator, and can
//!   still sweep while paused (an emergency exit).
//!
//! ## Code and upgrades
//!
//! A vault deployed by the Waypoint factory runs whatever Wasm the factory's
//! `vault` executable reference points at (CAP-85, Protocol 28), so the
//! platform can upgrade every merchant's vault in one timelocked transaction.
//! The vault's admin can opt out at any time with `pin` (run a fixed Wasm from
//! then on) and opt back in with `follow_fleet`.

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, Address, BytesN,
    ContractExecutable, ContractExecutableRef, Env, MuxedAddress, String,
};

/// Version of this vault code. Bumped with every release, so a fleet upgrade
/// is visible on-chain as a change in `version()`.
pub const VERSION: u32 = 2;

/// Length of the operator cap window, in seconds.
pub const DAY_SECONDS: u64 = 86_400;

/// Extend the instance TTL when fewer than this many ledgers remain.
const TTL_THRESHOLD: u32 = 120_960;
/// Extend the instance TTL to this many ledgers.
const TTL_EXTEND_TO: u32 = 518_400;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    /// The caller is neither the admin nor the operator.
    NotAuthorized = 1,
    /// The vault is paused and the caller is the operator.
    Paused = 2,
    /// Amounts must be greater than zero.
    InvalidAmount = 3,
    /// The operator's outflow for this token today would exceed the cap.
    CapExceeded = 4,
    /// Caps must be zero or greater.
    InvalidCap = 5,
    /// `settle` is off until the admin sets a float for the token.
    SettleDisabled = 6,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Admin,
    Operator,
    Treasury,
    Paused,
    /// Daily operator cap for a token (i128, token units). Missing means 0.
    Cap(Address),
    /// (day index, amount sent by the operator that day) for a token.
    Spent(Address),
    /// Balance of a token kept in the vault by `settle` (v2). Missing means settle is off.
    Float(Address),
}

/// The operator's remaining room for a token today.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CapStatus {
    pub cap: i128,
    pub spent_today: i128,
    pub day: u64,
}

// ---------------------------------------------------------------- events

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Sweep {
    #[topic]
    pub token: Address,
    pub to: Address,
    pub amount: i128,
    pub by: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Refund {
    #[topic]
    pub token: Address,
    #[topic]
    pub reference: u64,
    pub to: Address,
    pub to_muxed_id: Option<u64>,
    pub amount: i128,
    pub by: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Payout {
    #[topic]
    pub token: Address,
    #[topic]
    pub reference: u64,
    pub to: Address,
    pub to_muxed_id: Option<u64>,
    pub amount: i128,
    pub by: Address,
}

/// Excess above the float moved to the treasury by `settle` (v2).
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Settled {
    #[topic]
    pub token: Address,
    pub to: Address,
    pub amount: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FloatSet {
    #[topic]
    pub token: Address,
    pub float: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CapSet {
    #[topic]
    pub token: Address,
    pub cap: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PauseSet {
    pub paused: bool,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RoleSet {
    #[topic]
    pub role: u32,
    pub address: Address,
}

/// The vault's code was pinned to a fixed Wasm (it no longer follows a fleet).
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Pinned {
    pub wasm_hash: BytesN<32>,
}

/// The vault's code now follows an executable reference owned by `owner`.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FleetJoined {
    #[topic]
    pub owner: Address,
    pub tag: String,
}

/// Role ids used in `RoleSet` events.
pub const ROLE_ADMIN: u32 = 0;
pub const ROLE_OPERATOR: u32 = 1;
pub const ROLE_TREASURY: u32 = 2;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Role {
    Admin,
    Operator,
}

#[contract]
pub struct Vault;

#[contractimpl]
impl Vault {
    pub fn __constructor(env: Env, admin: Address, operator: Address, treasury: Address) {
        let s = env.storage().instance();
        s.set(&DataKey::Admin, &admin);
        s.set(&DataKey::Operator, &operator);
        s.set(&DataKey::Treasury, &treasury);
        s.set(&DataKey::Paused, &false);
        bump(&env);
    }

    // ------------------------------------------------------------ views

    pub fn admin(env: Env) -> Address {
        get_addr(&env, &DataKey::Admin)
    }

    pub fn operator(env: Env) -> Address {
        get_addr(&env, &DataKey::Operator)
    }

    pub fn treasury(env: Env) -> Address {
        get_addr(&env, &DataKey::Treasury)
    }

    pub fn paused(env: Env) -> bool {
        is_paused(&env)
    }

    /// Balance of `token` that `settle` keeps in the vault, if settling is on.
    pub fn float(env: Env, token: Address) -> Option<i128> {
        env.storage().instance().get(&DataKey::Float(token))
    }

    /// Version of the code this vault is running.
    pub fn version(_env: Env) -> u32 {
        VERSION
    }

    /// This vault's balance of `token`.
    pub fn balance(env: Env, token: Address) -> i128 {
        token::TokenClient::new(&env, &token).balance(&env.current_contract_address())
    }

    /// The operator's cap and spend for `token` in the current day window.
    pub fn cap_status(env: Env, token: Address) -> CapStatus {
        let today = today(&env);
        CapStatus {
            cap: cap_of(&env, &token),
            spent_today: spent_on(&env, &token, today),
            day: today,
        }
    }

    // ------------------------------------------------------------ admin

    /// Hand over the admin role. Both the current and the new admin sign, so
    /// the role can never move to an address nobody controls.
    pub fn set_admin(env: Env, new_admin: Address) {
        Self::admin(env.clone()).require_auth();
        new_admin.require_auth();
        env.storage().instance().set(&DataKey::Admin, &new_admin);
        RoleSet {
            role: ROLE_ADMIN,
            address: new_admin,
        }
        .publish(&env);
        bump(&env);
    }

    pub fn set_operator(env: Env, operator: Address) {
        Self::admin(env.clone()).require_auth();
        env.storage().instance().set(&DataKey::Operator, &operator);
        RoleSet {
            role: ROLE_OPERATOR,
            address: operator,
        }
        .publish(&env);
        bump(&env);
    }

    pub fn set_treasury(env: Env, treasury: Address) {
        Self::admin(env.clone()).require_auth();
        env.storage().instance().set(&DataKey::Treasury, &treasury);
        RoleSet {
            role: ROLE_TREASURY,
            address: treasury,
        }
        .publish(&env);
        bump(&env);
    }

    /// Set how much of `token` the operator may refund or pay out per day.
    /// Zero (the default) means the operator cannot send that token at all.
    pub fn set_daily_cap(env: Env, token: Address, cap: i128) -> Result<(), Error> {
        Self::admin(env.clone()).require_auth();
        if cap < 0 {
            return Err(Error::InvalidCap);
        }
        env.storage()
            .instance()
            .set(&DataKey::Cap(token.clone()), &cap);
        CapSet { token, cap }.publish(&env);
        bump(&env);
        Ok(())
    }

    /// Turn on `settle` for `token`: keep `float` in the vault for refunds and
    /// let anyone move the rest to the treasury.
    pub fn set_float(env: Env, token: Address, float: i128) -> Result<(), Error> {
        Self::admin(env.clone()).require_auth();
        if float < 0 {
            return Err(Error::InvalidCap);
        }
        env.storage()
            .instance()
            .set(&DataKey::Float(token.clone()), &float);
        FloatSet { token, float }.publish(&env);
        bump(&env);
        Ok(())
    }

    /// Turn `settle` off for `token` again.
    pub fn clear_float(env: Env, token: Address) {
        Self::admin(env.clone()).require_auth();
        env.storage().instance().remove(&DataKey::Float(token));
        bump(&env);
    }

    /// Freeze the operator. The admin can still sweep, refund and pay out.
    pub fn pause(env: Env) {
        Self::admin(env.clone()).require_auth();
        env.storage().instance().set(&DataKey::Paused, &true);
        PauseSet { paused: true }.publish(&env);
        bump(&env);
    }

    pub fn unpause(env: Env) {
        Self::admin(env.clone()).require_auth();
        env.storage().instance().set(&DataKey::Paused, &false);
        PauseSet { paused: false }.publish(&env);
        bump(&env);
    }

    /// Run a fixed, already uploaded Wasm from now on. For a fleet vault this
    /// is the opt-out: later fleet upgrades no longer apply to it.
    pub fn pin(env: Env, wasm_hash: BytesN<32>) {
        Self::admin(env.clone()).require_auth();
        env.deployer()
            .update_current_contract(ContractExecutable::Wasm(wasm_hash.clone()));
        Pinned { wasm_hash }.publish(&env);
    }

    /// Run whatever Wasm `owner` stores under the executable reference `tag`
    /// (CAP-85), so the vault takes part in that fleet's upgrades.
    pub fn follow_fleet(env: Env, owner: Address, tag: String) {
        Self::admin(env.clone()).require_auth();
        env.deployer()
            .update_current_contract(ContractExecutable::ExternalRef(ContractExecutableRef {
                owner: owner.clone(),
                tag: tag.clone(),
            }));
        FleetJoined { owner, tag }.publish(&env);
    }

    // ------------------------------------------------------------ money out

    /// Move `amount` of `token` to the treasury. Admin or operator; the
    /// destination is fixed, so this is not capped.
    pub fn sweep(env: Env, caller: Address, token: Address, amount: i128) -> Result<(), Error> {
        caller.require_auth();
        authorize(&env, &caller)?;
        check_amount(amount)?;
        let treasury = Self::treasury(env.clone());
        token::TokenClient::new(&env, &token).transfer(
            &env.current_contract_address(),
            &treasury,
            &amount,
        );
        Sweep {
            token,
            to: treasury,
            amount,
            by: caller,
        }
        .publish(&env);
        bump(&env);
        Ok(())
    }

    /// Move everything above the float to the treasury. Anyone can call it
    /// (a cron job, a keeper): the destination is fixed, so no key is needed
    /// and pausing doesn't block it. Returns the amount moved.
    pub fn settle(env: Env, token: Address) -> Result<i128, Error> {
        let float = Self::float(env.clone(), token.clone()).ok_or(Error::SettleDisabled)?;
        let client = token::TokenClient::new(&env, &token);
        let excess = client.balance(&env.current_contract_address()) - float;
        if excess <= 0 {
            return Ok(0);
        }
        let treasury = Self::treasury(env.clone());
        client.transfer(&env.current_contract_address(), &treasury, &excess);
        Settled {
            token,
            to: treasury,
            amount: excess,
        }
        .publish(&env);
        bump(&env);
        Ok(excess)
    }

    /// Send `amount` of `token` back to a payer. `reference` is the invoice
    /// or payment id it settles. Operator calls count against the daily cap.
    pub fn refund(
        env: Env,
        caller: Address,
        token: Address,
        to: MuxedAddress,
        amount: i128,
        reference: u64,
    ) -> Result<(), Error> {
        send_out(&env, &caller, &token, &to, amount)?;
        Refund {
            token,
            reference,
            to: to.address(),
            to_muxed_id: to.id(),
            amount,
            by: caller,
        }
        .publish(&env);
        Ok(())
    }

    /// Pay `amount` of `token` to a seller or other recipient (marketplace
    /// payouts). Same rules as `refund`.
    pub fn payout(
        env: Env,
        caller: Address,
        token: Address,
        to: MuxedAddress,
        amount: i128,
        reference: u64,
    ) -> Result<(), Error> {
        send_out(&env, &caller, &token, &to, amount)?;
        Payout {
            token,
            reference,
            to: to.address(),
            to_muxed_id: to.id(),
            amount,
            by: caller,
        }
        .publish(&env);
        Ok(())
    }
}

// ---------------------------------------------------------------- helpers

/// Keep the instance, its code and (for fleet vaults) the executable
/// reference entry alive.
fn bump(env: &Env) {
    env.deployer()
        .extend_ttl(env.current_contract_address(), TTL_THRESHOLD, TTL_EXTEND_TO);
}

fn get_addr(env: &Env, key: &DataKey) -> Address {
    env.storage().instance().get(key).unwrap()
}

fn is_paused(env: &Env) -> bool {
    env.storage()
        .instance()
        .get(&DataKey::Paused)
        .unwrap_or(false)
}

fn today(env: &Env) -> u64 {
    env.ledger().timestamp() / DAY_SECONDS
}

fn cap_of(env: &Env, token: &Address) -> i128 {
    env.storage()
        .instance()
        .get(&DataKey::Cap(token.clone()))
        .unwrap_or(0)
}

fn spent_on(env: &Env, token: &Address, day: u64) -> i128 {
    let stored: Option<(u64, i128)> = env.storage().instance().get(&DataKey::Spent(token.clone()));
    match stored {
        Some((d, amount)) if d == day => amount,
        _ => 0,
    }
}

fn check_amount(amount: i128) -> Result<(), Error> {
    if amount <= 0 {
        Err(Error::InvalidAmount)
    } else {
        Ok(())
    }
}

/// Resolve the caller's role. A paused vault rejects the operator.
fn authorize(env: &Env, caller: &Address) -> Result<Role, Error> {
    let role = if *caller == get_addr(env, &DataKey::Admin) {
        Role::Admin
    } else if *caller == get_addr(env, &DataKey::Operator) {
        Role::Operator
    } else {
        return Err(Error::NotAuthorized);
    };
    if role == Role::Operator && is_paused(env) {
        return Err(Error::Paused);
    }
    Ok(role)
}

/// Shared path for `refund` and `payout`: auth, role, amount, cap, transfer.
fn send_out(
    env: &Env,
    caller: &Address,
    token: &Address,
    to: &MuxedAddress,
    amount: i128,
) -> Result<(), Error> {
    caller.require_auth();
    let role = authorize(env, caller)?;
    check_amount(amount)?;
    if role == Role::Operator {
        let day = today(env);
        let spent = spent_on(env, token, day)
            .checked_add(amount)
            .ok_or(Error::CapExceeded)?;
        if spent > cap_of(env, token) {
            return Err(Error::CapExceeded);
        }
        env.storage()
            .instance()
            .set(&DataKey::Spent(token.clone()), &(day, spent));
    }
    token::TokenClient::new(env, token).transfer(&env.current_contract_address(), to, &amount);
    bump(env);
    Ok(())
}

#[cfg(test)]
mod test;
