#![no_std]
//! # Waypoint factory (platform mode)
//!
//! One vault per merchant, one code reference for all of them.
//!
//! Vaults are deployed with a CAP-85 (Protocol 28) *external executable
//! reference*: their code is whatever Wasm hash this factory stores under the
//! [`VAULT_TAG`] tag. Changing that one entry upgrades every vault in the
//! fleet in a single transaction, with no window where some merchants run old
//! code and some run new.
//!
//! That is a lot of power over other people's money, so it is limited:
//! - **Timelock.** The platform admin can only *propose* a new Wasm. Anyone can
//!   read it (`pending_upgrade`, `UpgradeProposed` event), and it can only be
//!   applied once `upgrade_delay` seconds have passed.
//! - **Opt-out.** A merchant who disagrees calls `pin` on their vault before
//!   the upgrade applies, and keeps running the current code.
//! - **No back door.** The factory has no upgrade function and the delay is
//!   fixed at deployment, so the timelock can't be shortened or bypassed.
//!
//! Merchants create their own vaults (`create_vault` needs the merchant
//! admin's signature), so the platform never holds merchant keys.

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, xdr::ToXdr, Address, Bytes,
    BytesN, ContractExecutable, ContractExecutableRef, Env, String,
};

/// Executable reference tag that fleet vaults run.
pub const VAULT_TAG: &str = "vault";

const TTL_THRESHOLD: u32 = 120_960;
const TTL_EXTEND_TO: u32 = 518_400;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    /// There is no proposed upgrade to apply or cancel.
    NoPendingUpgrade = 1,
    /// The proposed upgrade's timelock has not passed yet.
    UpgradeNotReady = 2,
    /// The proposed Wasm is the one the fleet already runs.
    AlreadyCurrent = 3,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Admin,
    Delay,
    Pending,
    VaultCount,
}

/// A proposed fleet upgrade and the earliest time it can be applied.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PendingUpgrade {
    pub wasm_hash: BytesN<32>,
    pub eta: u64,
}

// ---------------------------------------------------------------- events

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VaultCreated {
    #[topic]
    pub vault: Address,
    #[topic]
    pub admin: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UpgradeProposed {
    pub wasm_hash: BytesN<32>,
    pub eta: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UpgradeCancelled {
    pub wasm_hash: BytesN<32>,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UpgradeApplied {
    pub from: BytesN<32>,
    pub to: BytesN<32>,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdminSet {
    pub admin: Address,
}

#[contract]
pub struct Factory;

#[contractimpl]
impl Factory {
    /// `vault_wasm` must already be uploaded. `upgrade_delay` (seconds) is
    /// fixed for the life of the factory.
    pub fn __constructor(env: Env, admin: Address, vault_wasm: BytesN<32>, upgrade_delay: u64) {
        let s = env.storage().instance();
        s.set(&DataKey::Admin, &admin);
        s.set(&DataKey::Delay, &upgrade_delay);
        s.set(&DataKey::VaultCount, &0u32);
        env.executable_refs().set(&tag(&env), &vault_wasm);
        bump(&env);
    }

    // ------------------------------------------------------------ views

    pub fn admin(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Admin).unwrap()
    }

    /// Seconds between proposing and applying a fleet upgrade.
    pub fn upgrade_delay(env: Env) -> u64 {
        env.storage().instance().get(&DataKey::Delay).unwrap()
    }

    /// The Wasm hash every fleet vault runs right now.
    pub fn vault_wasm(env: Env) -> BytesN<32> {
        env.executable_refs().get(&tag(&env)).unwrap()
    }

    pub fn pending_upgrade(env: Env) -> Option<PendingUpgrade> {
        env.storage().instance().get(&DataKey::Pending)
    }

    pub fn vault_count(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::VaultCount)
            .unwrap_or(0)
    }

    /// The address `create_vault(admin, .., salt)` will deploy to.
    pub fn vault_address(env: Env, admin: Address, salt: BytesN<32>) -> Address {
        env.deployer()
            .with_current_contract(vault_salt(&env, &admin, &salt))
            .deployed_address()
    }

    // ------------------------------------------------------------ merchants

    /// Deploy a vault for a merchant. The merchant's admin key signs, and is
    /// mixed into the salt so nobody can take a merchant's vault address.
    pub fn create_vault(
        env: Env,
        admin: Address,
        operator: Address,
        treasury: Address,
        salt: BytesN<32>,
    ) -> Address {
        admin.require_auth();
        let executable = ContractExecutable::ExternalRef(ContractExecutableRef {
            owner: env.current_contract_address(),
            tag: tag(&env),
        });
        let vault = env
            .deployer()
            .with_current_contract(vault_salt(&env, &admin, &salt))
            .deploy_contract(executable, (admin.clone(), operator, treasury));
        let count = Self::vault_count(env.clone()) + 1;
        env.storage().instance().set(&DataKey::VaultCount, &count);
        VaultCreated {
            vault: vault.clone(),
            admin,
        }
        .publish(&env);
        bump(&env);
        vault
    }

    // ------------------------------------------------------------ fleet upgrades

    /// Propose new vault code. Replaces any earlier proposal and restarts the
    /// clock. The Wasm must be uploaded before the upgrade is applied.
    pub fn propose_upgrade(env: Env, wasm_hash: BytesN<32>) -> Result<u64, Error> {
        Self::admin(env.clone()).require_auth();
        if wasm_hash == Self::vault_wasm(env.clone()) {
            return Err(Error::AlreadyCurrent);
        }
        let eta = env
            .ledger()
            .timestamp()
            .saturating_add(Self::upgrade_delay(env.clone()));
        env.storage().instance().set(
            &DataKey::Pending,
            &PendingUpgrade {
                wasm_hash: wasm_hash.clone(),
                eta,
            },
        );
        UpgradeProposed { wasm_hash, eta }.publish(&env);
        bump(&env);
        Ok(eta)
    }

    pub fn cancel_upgrade(env: Env) -> Result<(), Error> {
        Self::admin(env.clone()).require_auth();
        let pending = Self::pending_upgrade(env.clone()).ok_or(Error::NoPendingUpgrade)?;
        env.storage().instance().remove(&DataKey::Pending);
        UpgradeCancelled {
            wasm_hash: pending.wasm_hash,
        }
        .publish(&env);
        bump(&env);
        Ok(())
    }

    /// Apply the proposed upgrade to every fleet vault at once. Anyone can
    /// call this once the timelock has passed.
    pub fn apply_upgrade(env: Env) -> Result<(), Error> {
        let pending = Self::pending_upgrade(env.clone()).ok_or(Error::NoPendingUpgrade)?;
        if env.ledger().timestamp() < pending.eta {
            return Err(Error::UpgradeNotReady);
        }
        let from = Self::vault_wasm(env.clone());
        env.executable_refs().set(&tag(&env), &pending.wasm_hash);
        env.storage().instance().remove(&DataKey::Pending);
        UpgradeApplied {
            from,
            to: pending.wasm_hash,
        }
        .publish(&env);
        bump(&env);
        Ok(())
    }

    /// Hand over the platform admin role; both keys sign.
    pub fn set_admin(env: Env, new_admin: Address) {
        Self::admin(env.clone()).require_auth();
        new_admin.require_auth();
        env.storage().instance().set(&DataKey::Admin, &new_admin);
        AdminSet { admin: new_admin }.publish(&env);
        bump(&env);
    }
}

// ---------------------------------------------------------------- helpers

fn tag(env: &Env) -> String {
    String::from_str(env, VAULT_TAG)
}

/// sha256(admin XDR || salt): the merchant's key is part of the vault address.
fn vault_salt(env: &Env, admin: &Address, salt: &BytesN<32>) -> BytesN<32> {
    let mut bytes: Bytes = admin.clone().to_xdr(env);
    bytes.append(&Bytes::from(salt.clone()));
    env.crypto().sha256(&bytes).into()
}

/// Keep the factory instance and the fleet's executable reference alive.
fn bump(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    env.executable_refs()
        .extend_ttl(&tag(env), TTL_THRESHOLD, TTL_EXTEND_TO);
}

#[cfg(test)]
mod test;
