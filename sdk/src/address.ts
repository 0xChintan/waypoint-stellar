// `W…` deposit addresses without the Stellar SDK. A muxed contract address
// (CAP-84, SEP-23) is a strkey whose payload is the 32-byte contract id
// followed by a 64-bit big-endian id.

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const VERSION_CONTRACT = 2 << 3; // "C…"
const VERSION_MUXED_CONTRACT = 22 << 3; // "W…"

/** Largest id a deposit address can carry (u64). */
export const MAX_DEPOSIT_ID = (1n << 64n) - 1n;

/** The deposit address for `id` on the vault `contractId` (`C…`). */
export function depositAddress(contractId: string, id: bigint | number | string): string {
  const muxId = BigInt(id);
  if (muxId < 0n || muxId > MAX_DEPOSIT_ID) throw new RangeError(`Deposit id out of u64 range: ${id}`);
  const payload = new Uint8Array(40);
  payload.set(decode(contractId, VERSION_CONTRACT, 32));
  new DataView(payload.buffer).setBigUint64(32, muxId);
  return encode(VERSION_MUXED_CONTRACT, payload);
}

/** Split a `W…` address into its contract id and deposit id. */
export function parseDepositAddress(address: string): { contractId: string; id: bigint } {
  const payload = decode(address, VERSION_MUXED_CONTRACT, 40);
  return {
    contractId: encode(VERSION_CONTRACT, payload.slice(0, 32)),
    id: new DataView(payload.buffer, payload.byteOffset).getBigUint64(32),
  };
}

export function isDepositAddress(address: string): boolean {
  try {
    decode(address, VERSION_MUXED_CONTRACT, 40);
    return true;
  } catch {
    return false;
  }
}

function encode(version: number, payload: Uint8Array): string {
  const data = new Uint8Array(payload.length + 3);
  data[0] = version;
  data.set(payload, 1);
  const crc = crc16(data.subarray(0, payload.length + 1));
  data[payload.length + 1] = crc & 0xff; // little-endian
  data[payload.length + 2] = crc >> 8;
  return base32(data);
}

function decode(address: string, version: number, payloadLength: number): Uint8Array {
  const data = unbase32(address);
  const kind = version === VERSION_CONTRACT ? "contract id (C…)" : "deposit address (W…)";
  if (!data || data.length !== payloadLength + 3 || data[0] !== version) throw new Error(`Not a ${kind}: ${address}`);
  const payload = data.slice(1, payloadLength + 1);
  // Re-encoding must give the same text: rejects bad checksums and non-canonical forms.
  if (encode(version, payload) !== address) throw new Error(`Invalid ${kind}: ${address}`);
  return payload;
}

/** CRC16-XModem, as strkeys use. */
function crc16(bytes: Uint8Array): number {
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

function base32(bytes: Uint8Array): string {
  let out = "";
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = ((value << 8) | byte) & 0xffff; // at most 12 bits are pending
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function unbase32(text: string): Uint8Array | null {
  const out: number[] = [];
  let bits = 0;
  let value = 0;
  for (const ch of text) {
    const v = ALPHABET.indexOf(ch);
    if (v < 0) return null;
    value = ((value << 5) | v) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}
