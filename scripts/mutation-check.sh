#!/usr/bin/env bash
# Checks that the contract property tests catch real bugs: plants one bug at a
# time in the contract source, runs only the randomized property test, and
# expects it to fail. The source is restored after each bug (git checkout).
#
#   scripts/mutation-check.sh        # about 4 minutes
#
# Refuses to run if the contract sources have uncommitted changes.
set -euo pipefail
[ -f "$HOME/.cargo/env" ] && . "$HOME/.cargo/env"
cd "$(dirname "$0")/.."

VAULT=contracts/vault/src/lib.rs
FACTORY=contracts/factory/src/lib.rs
git diff --quiet -- "$VAULT" "$FACTORY" || { echo "Commit or stash your changes to $VAULT and $FACTORY first." >&2; exit 1; }
trap 'git checkout -q -- "$VAULT" "$FACTORY"' EXIT

missed=0
check() { # file, test, description, perl substitution
  local file=$1 test=$2 what=$3 sub=$4
  perl -0pi -e "$sub" "$file"
  if git diff --quiet -- "$file"; then echo "  ?  $what (the bug no longer applies to the source; update this script)"; missed=1; return; fi
  if ! cargo test -q -p "$test" --test properties --no-run >/dev/null 2>&1; then
    echo "  ?  $what (does not compile; update this script)"; missed=1; git checkout -q -- "$file"; return
  fi
  if cargo test -q -p "$test" --test properties -- matches_its_model >/dev/null 2>&1; then
    echo "  ✗  $what: NOT caught"; missed=1
  else
    echo "  ✓  $what: caught"
  fi
  git checkout -q -- "$file"
}

echo "Vault (randomized test: vault_matches_its_model)"
check $VAULT waypoint-vault "operator cap rejects the exact cap" 's/if spent > cap_of\(env, token\)/if spent >= cap_of(env, token)/'
check $VAULT waypoint-vault "operator cap lets one extra unit through" 's/if spent > cap_of\(env, token\)/if spent > cap_of(env, token).saturating_add(1)/'
check $VAULT waypoint-vault "pause does not stop the operator" 's/if role == Role::Operator && is_paused\(env\)/if false \&\& is_paused(env)/'
check $VAULT waypoint-vault "daily cap window never resets" 's/Some\(\(d, amount\)\) if d == day => amount/Some((_d, amount)) => amount/'
check $VAULT waypoint-vault "settle sends one unit of the float" 's/let excess = client.balance\(&env.current_contract_address\(\)\) - float;/let excess = client.balance(\&env.current_contract_address()) - float + 1;/'
check $VAULT waypoint-vault "strangers are treated as the operator" 's/return Err\(Error::NotAuthorized\);/return Ok(Role::Operator);/'

echo "Factory (randomized test: fleet_matches_its_model)"
check $FACTORY waypoint-factory "apply ignores the timelock" 's/if env.ledger\(\).timestamp\(\) < pending.eta \{/if false \&\& env.ledger().timestamp() < pending.eta {/'
check $FACTORY waypoint-factory "timelock one second short" 's/\.saturating_add\(Self::upgrade_delay\(env.clone\(\)\)\);/.saturating_add(Self::upgrade_delay(env.clone()) - 1);/'
check $FACTORY waypoint-factory "cancel leaves the proposal in place" 's/(let pending = Self::pending_upgrade\(env.clone\(\)\).ok_or\(Error::NoPendingUpgrade\)\?;\n\s*)env.storage\(\).instance\(\).remove\(&DataKey::Pending\);/$1/'
check $FACTORY waypoint-factory "apply leaves the proposal (can be applied again)" 's/(env.executable_refs\(\).set\(&tag\(&env\), &pending.wasm_hash\);\n\s*)env.storage\(\).instance\(\).remove\(&DataKey::Pending\);/$1/'
check $FACTORY waypoint-factory "the fleet's current code can be proposed again" 's/if wasm_hash == Self::vault_wasm\(env.clone\(\)\) \{/if false {/'

[ "$missed" = 0 ] && echo "All planted bugs were caught." || { echo "Some planted bugs were not caught." >&2; exit 1; }
