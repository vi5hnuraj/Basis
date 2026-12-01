import { hashTypedData, hexToBigInt, recoverTypedDataAddress, type Address, type Hex, type LocalAccount } from 'viem';
import { prepareTypedIntent, type TradeIntent } from '../../shared/src/trade-intent.js';

/** PAPER_VIRTUAL has no guard: intents are signed for this placeholder (the ecrecover precompile, where no guard can exist). */
export const PAPER_GUARD: Address = '0x0000000000000000000000000000000000000001';

const CHAIN_ID = 177;

/** A TradeIntent as plain JSON: every uint wider than 32 bits is a decimal string. */
export interface TradeIntentJson {
  sessionId: string;
  policyVersion: number;
  strategyPolicyHash: Hex;
  intentNonce: string;
  direction: 0 | 1;
  amountInRaw: string;
  referenceAmountOutRaw: string;
  amountOutMinimumRaw: string;
  quoteObservedAt: string;
  quoteBlockNumber: string;
  quoteBlockHash: Hex;
  deadline: string;
  evidenceHash: Hex;
}

/** Bit width of each decimal-string field, as in the Solidity struct. */
const UINT_BITS = {
  sessionId: 64,
  intentNonce: 256,
  amountInRaw: 256,
  referenceAmountOutRaw: 256,
  amountOutMinimumRaw: 256,
  quoteObservedAt: 64,
  quoteBlockNumber: 256,
  deadline: 64,
} as const;
const KEYS: readonly (keyof TradeIntentJson)[] = [
  'sessionId',
  'policyVersion',
  'strategyPolicyHash',
  'intentNonce',
  'direction',
  'amountInRaw',
  'referenceAmountOutRaw',
  'amountOutMinimumRaw',
  'quoteObservedAt',
  'quoteBlockNumber',
  'quoteBlockHash',
  'deadline',
  'evidenceHash',
];

export function intentToJson(i: TradeIntent): TradeIntentJson {
  return {
    sessionId: i.sessionId.toString(),
    policyVersion: i.policyVersion,
    strategyPolicyHash: i.strategyPolicyHash,
    intentNonce: i.intentNonce.toString(),
    direction: i.direction,
    amountInRaw: i.amountInRaw.toString(),
    referenceAmountOutRaw: i.referenceAmountOutRaw.toString(),
    amountOutMinimumRaw: i.amountOutMinimumRaw.toString(),
    quoteObservedAt: i.quoteObservedAt.toString(),
    quoteBlockNumber: i.quoteBlockNumber.toString(),
    quoteBlockHash: i.quoteBlockHash,
    deadline: i.deadline.toString(),
    evidenceHash: i.evidenceHash,
  };
}

const invalid = (): never => {
  throw Error('INTENT_JSON_INVALID');
};

function uint(value: unknown, bits: number): bigint {
  // Decimal strings only: a JSON number above 2^53 has already been rounded by the parser.
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value) || value.length > 78) return invalid();
  const n = BigInt(value);
  return n < 1n << BigInt(bits) ? n : invalid();
}

// Lowercased so string comparison with keccak256 output (always lowercase) works.
const bytes32 = (value: unknown): Hex =>
  typeof value === 'string' && /^0x[0-9a-fA-F]{64}$/.test(value) ? (value.toLowerCase() as Hex) : invalid();

/** Field-level validation: exactly the 13 keys, uint widths, bytes32 shape. Semantic checks stay in prepareTypedIntent. */
export function intentFromJson(j: unknown): TradeIntent {
  if (typeof j !== 'object' || j === null || Array.isArray(j)) return invalid();
  const o = j as Record<string, unknown>;
  const keys = Object.keys(o);
  if (keys.length !== KEYS.length || !KEYS.every((k) => Object.hasOwn(o, k))) return invalid();
  const { policyVersion, direction } = o;
  if (typeof policyVersion !== 'number' || !Number.isSafeInteger(policyVersion) || policyVersion < 0 || policyVersion >= 2 ** 32) {
    return invalid();
  }
  if (direction !== 0 && direction !== 1) return invalid();
  return {
    sessionId: uint(o.sessionId, UINT_BITS.sessionId),
    policyVersion,
    strategyPolicyHash: bytes32(o.strategyPolicyHash),
    intentNonce: uint(o.intentNonce, UINT_BITS.intentNonce),
    direction,
    amountInRaw: uint(o.amountInRaw, UINT_BITS.amountInRaw),
    referenceAmountOutRaw: uint(o.referenceAmountOutRaw, UINT_BITS.referenceAmountOutRaw),
    amountOutMinimumRaw: uint(o.amountOutMinimumRaw, UINT_BITS.amountOutMinimumRaw),
    quoteObservedAt: uint(o.quoteObservedAt, UINT_BITS.quoteObservedAt),
    quoteBlockNumber: uint(o.quoteBlockNumber, UINT_BITS.quoteBlockNumber),
    quoteBlockHash: bytes32(o.quoteBlockHash),
    deadline: uint(o.deadline, UINT_BITS.deadline),
    evidenceHash: bytes32(o.evidenceHash),
  };
}

type TypedIntent = Parameters<typeof hashTypedData>[0];

// prepareTypedIntent validates every field; its types come from a JSON import (not literal), so viem needs the cast.
const typedIntent = (guard: Address, i: TradeIntent) => prepareTypedIntent(CHAIN_ID, guard, i) as unknown as TypedIntent;

/** EIP-712 digest; equals guard.hashIntent(i). */
export function intentDigest(guard: Address, i: TradeIntent): Hex {
  return hashTypedData(typedIntent(guard, i));
}

export async function signIntent(account: LocalAccount, guard: Address, i: TradeIntent): Promise<Hex> {
  return account.signTypedData(typedIntent(guard, i));
}

const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const SECP256K1_HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

/**
 * Accepts only what the guard's ECDSA.recover accepts (65 bytes, v 27 or 28, 0 < r < n, 0 < s <= n/2, r on the curve),
 * so a signature that passes here cannot revert on-chain for its shape; anything else is SIGNATURE_INVALID.
 * viem alone would also take v 0/1 and high s, and throws its own errors for the rest.
 */
export async function recoverIntentSigner(guard: Address, i: TradeIntent, signature: Hex): Promise<Address> {
  const typed = typedIntent(guard, i); // a bad intent or guard keeps its own error code
  if (typeof signature !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(signature)) throw Error('SIGNATURE_INVALID');
  const r = hexToBigInt(`0x${signature.slice(2, 66)}`);
  const s = hexToBigInt(`0x${signature.slice(66, 130)}`);
  const v = Number.parseInt(signature.slice(130), 16);
  if ((v !== 27 && v !== 28) || r === 0n || r >= SECP256K1_N || s === 0n || s > SECP256K1_HALF_N) throw Error('SIGNATURE_INVALID');
  try {
    return await recoverTypedDataAddress({ ...typed, signature });
  } catch {
    // e.g. an r with no point on the curve: ecrecover returns address(0) there and the guard reverts.
    throw Error('SIGNATURE_INVALID');
  }
}
