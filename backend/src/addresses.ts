import { encodeMuxedContractAddress, StrKey } from "@stellar/stellar-sdk";

/** Largest multiplexing id a W... address can carry (u64). */
export const MAX_MUX_ID = (1n << 64n) - 1n;

/**
 * The deposit address for one invoice or customer: the vault contract plus a
 * 64-bit id, as a muxed contract address (`W...`, CAP-84 / SEP-23).
 */
export function depositAddress(vaultId: string, muxId: bigint): string {
  if (!StrKey.isValidContract(vaultId)) throw new Error(`Not a contract id: ${vaultId}`);
  if (muxId < 0n || muxId > MAX_MUX_ID) throw new RangeError(`Mux id out of u64 range: ${muxId}`);
  return encodeMuxedContractAddress(vaultId, muxId.toString());
}

/** Split a `W...` address back into its contract id and mux id. */
export function parseDepositAddress(address: string): { contractId: string; muxId: bigint } {
  if (!StrKey.isValidMuxedContract(address)) throw new Error(`Not a muxed contract address: ${address}`);
  // Payload layout (SEP-23): 32-byte contract id followed by the 8-byte big-endian id.
  const raw = Buffer.from(StrKey.decodeMuxedContract(address));
  return {
    contractId: StrKey.encodeContract(raw.subarray(0, 32)),
    muxId: raw.readBigUInt64BE(32),
  };
}

export function isDepositAddress(address: string): boolean {
  return StrKey.isValidMuxedContract(address);
}
