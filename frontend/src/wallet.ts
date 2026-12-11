import { StellarWalletsKit } from "@creit.tech/stellar-wallets-kit/sdk";
import { AlbedoModule } from "@creit.tech/stellar-wallets-kit/modules/albedo";
import { VarialModule } from "@creit.tech/stellar-wallets-kit/modules/varial";
import { xBullModule } from "@creit.tech/stellar-wallets-kit/modules/xbull";
import { Networks } from "@creit.tech/stellar-wallets-kit/types";
import { Address, BASE_FEE, Contract, nativeToScVal, rpc, TransactionBuilder } from "@stellar/stellar-sdk";

let initialized = false;

function init(networkPassphrase: string) {
  if (initialized) return;
  StellarWalletsKit.init({
    // Only the wallets we list are bundled (no Ledger/WalletConnect code).
    // Albedo signs in a web page, so it works without installing an extension.
    modules: [new VarialModule(), new xBullModule(), new AlbedoModule()],
    network: networkPassphrase === Networks.PUBLIC ? Networks.PUBLIC : Networks.TESTNET,
  });
  initialized = true;
}

export interface WalletPayment {
  rpcUrl: string;
  networkPassphrase: string;
  /** The token's Stellar Asset Contract. */
  tokenContract: string;
  /** The deposit address (W...). */
  to: string;
  amount: bigint;
  onStep?: (step: string) => void;
}

/**
 * Pay a W... deposit address from the user's wallet.
 *
 * Classic `Payment` operations cannot target a muxed contract address, so this
 * builds a Soroban call to the token's `transfer(from, to, amount)`. The wallet
 * only has to sign; the payer's account is the transaction source, so its
 * signature also covers `from.require_auth()`.
 */
export async function payWithWallet(p: WalletPayment): Promise<string> {
  init(p.networkPassphrase);
  p.onStep?.("Choose a wallet…");
  const { address } = await StellarWalletsKit.authModal();

  p.onStep?.("Preparing transaction…");
  const server = new rpc.Server(p.rpcUrl);
  const account = await server.getAccount(address);
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: p.networkPassphrase })
    .addOperation(
      new Contract(p.tokenContract).call(
        "transfer",
        new Address(address).toScVal(),
        new Address(p.to).toScVal(),
        nativeToScVal(p.amount, { type: "i128" }),
      ),
    )
    .setTimeout(180)
    .build();
  const prepared = await server.prepareTransaction(tx);

  p.onStep?.("Approve in your wallet…");
  const { signedTxXdr } = await StellarWalletsKit.signTransaction(prepared.toXDR(), {
    networkPassphrase: p.networkPassphrase,
    address,
  });

  p.onStep?.("Submitting…");
  const sent = await server.sendTransaction(TransactionBuilder.fromXDR(signedTxXdr, p.networkPassphrase));
  if (sent.status === "ERROR") throw new Error("The network rejected the transaction");
  const done = await server.pollTransaction(sent.hash, { attempts: 30 });
  if (done.status !== rpc.Api.GetTransactionStatus.SUCCESS) throw new Error(`Transaction ${done.status}`);
  return sent.hash;
}
