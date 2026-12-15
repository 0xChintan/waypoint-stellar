import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  nativeToScVal,
  rpc,
  scValToNative,
  TransactionBuilder,
  type xdr,
} from "@stellar/stellar-sdk";

/** Vault contract errors (contracts/vault/src/lib.rs). */
const VAULT_ERRORS: Record<string, string> = {
  "1": "NotAuthorized: caller is neither admin nor operator",
  "2": "Paused: the vault is paused for the operator",
  "3": "InvalidAmount: amount must be greater than zero",
  "4": "CapExceeded: this would go over the operator's daily cap",
  "5": "InvalidCap: cap must be zero or greater",
  "6": "SettleDisabled: set a float for this token first",
};

export class ChainError extends Error {}

/** Turn RPC/host errors into something a person can act on. */
export function explainError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  const m = msg.match(/Error\(Contract, #(\d+)\)/);
  if (m && VAULT_ERRORS[m[1]]) return VAULT_ERRORS[m[1]];
  if (/balance is not sufficient|BalanceError|resulting balance/i.test(msg)) return "Insufficient balance";
  if (/trustline/i.test(msg)) return "The destination has no trustline for this asset";
  return msg.length > 300 ? `${msg.slice(0, 300)}…` : msg;
}

export const scAddress = (address: string): xdr.ScVal => new Address(address).toScVal();
export const scI128 = (n: bigint): xdr.ScVal => nativeToScVal(n, { type: "i128" });
export const scU64 = (n: bigint): xdr.ScVal => nativeToScVal(n, { type: "u64" });

/** Which code a contract runs: its own Wasm, or a CAP-85 reference to a fleet's Wasm. */
export interface CodeInfo {
  mode: "fleet" | "pinned" | "builtin";
  wasmHash: string | null;
  owner?: string;
  tag?: string;
}

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

export class Chain {
  readonly server: rpc.Server;

  constructor(
    rpcUrl: string,
    private networkPassphrase: string,
  ) {
    this.server = new rpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith("http://") });
  }

  /** Simulate a read-only call and return its decoded result. */
  async read<T = unknown>(contractId: string, method: string, args: xdr.ScVal[], source: string): Promise<T> {
    const tx = new TransactionBuilder(new Account(source, "0"), {
      fee: BASE_FEE,
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(new Contract(contractId).call(method, ...args))
      .setTimeout(30)
      .build();
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new ChainError(explainError(sim.error));
    if (!sim.result) throw new ChainError(`${method}: no result`);
    return scValToNative(sim.result.retval) as T;
  }

  /** Build, simulate, sign, submit and wait. Returns the transaction hash. */
  async invoke(contractId: string, method: string, args: xdr.ScVal[], signer: Keypair): Promise<string> {
    const account = await this.server.getAccount(signer.publicKey());
    const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: this.networkPassphrase })
      .addOperation(new Contract(contractId).call(method, ...args))
      .setTimeout(60)
      .build();
    let prepared;
    try {
      prepared = await this.server.prepareTransaction(tx);
    } catch (err) {
      throw new ChainError(explainError(err));
    }
    prepared.sign(signer);
    const sent = await this.server.sendTransaction(prepared);
    if (sent.status === "ERROR" || sent.status === "TRY_AGAIN_LATER") {
      throw new ChainError(`Submit failed: ${sent.status}`);
    }
    const done = await this.server.pollTransaction(sent.hash, { attempts: 30 });
    if (done.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
      throw new ChainError(`Transaction ${sent.hash} ${done.status}`);
    }
    return sent.hash;
  }

  /** Read a contract's executable from the ledger and resolve fleet references. */
  async code(contractId: string): Promise<CodeInfo> {
    const exe = (await this.server.getContractInstance(contractId)).executable;
    if (exe.type === "contractExecutableExternalRef") {
      const ref = exe.externalRef;
      return {
        mode: "fleet",
        wasmHash: hex(await this.server.getExternalRefWasmHash(ref)),
        owner: Address.fromScAddress(ref.executableOwner).toString(),
        tag: Buffer.from(ref.tag.bytes).toString("utf8"),
      };
    }
    if (exe.type === "contractExecutableWasm") return { mode: "pinned", wasmHash: hex(exe.wasmHash.toBytes()) };
    return { mode: "builtin", wasmHash: null };
  }

  async latestLedger(): Promise<number> {
    return (await this.server.getLatestLedger()).sequence;
  }
}

export const keypair = (secret: string) => Keypair.fromSecret(secret);
