import { describe, expect, it } from 'vitest';
import { getAddress, hexToBigInt, numberToHex, recoverAddress, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import golden from '../../contracts/test/fixtures/trade-intent-golden.json';
import type { TradeIntent } from '../../packages/shared/src/trade-intent.js';
import {
  PAPER_GUARD,
  intentDigest,
  intentFromJson,
  intentToJson,
  recoverIntentSigner,
  signIntent,
  type TradeIntentJson,
} from '../../packages/chain/src/intent.js';

const GOLDEN_GUARD = golden.domain.verifyingContract as Address;
const GUARD = getAddress(`0x${'ab'.repeat(20)}`);
const m = golden.message;
const goldenIntent: TradeIntent = {
  sessionId: BigInt(m.sessionId),
  policyVersion: m.policyVersion,
  strategyPolicyHash: m.strategyPolicyHash as Hex,
  intentNonce: BigInt(m.intentNonce),
  direction: m.direction as 0 | 1,
  amountInRaw: BigInt(m.amountInRaw),
  referenceAmountOutRaw: BigInt(m.referenceAmountOutRaw),
  amountOutMinimumRaw: BigInt(m.amountOutMinimumRaw),
  quoteObservedAt: BigInt(m.quoteObservedAt),
  quoteBlockNumber: BigInt(m.quoteBlockNumber),
  quoteBlockHash: m.quoteBlockHash as Hex,
  deadline: BigInt(m.deadline),
  evidenceHash: m.evidenceHash as Hex,
};

describe('intentDigest', () => {
  it('equals the golden digest (what the contract hashIntent returns for this intent and guard)', () => {
    expect(golden.domain).toEqual({ name: 'BasisGuard', version: '1', chainId: 177, verifyingContract: GOLDEN_GUARD });
    expect(intentDigest(GOLDEN_GUARD, goldenIntent)).toBe(golden.digest);
  });

  it('parses the golden message as TradeIntentJson and hashes it to the same digest', () => {
    const parsed = intentFromJson(golden.message);
    expect(parsed).toEqual(goldenIntent);
    expect(intentDigest(GOLDEN_GUARD, parsed)).toBe(golden.digest);
  });

  it('binds the guard address and every field', () => {
    expect(intentDigest(GUARD, goldenIntent)).not.toBe(golden.digest);
    expect(intentDigest(GOLDEN_GUARD, { ...goldenIntent, intentNonce: goldenIntent.intentNonce + 1n })).not.toBe(golden.digest);
    expect(intentDigest(GOLDEN_GUARD, { ...goldenIntent, direction: 1 })).not.toBe(golden.digest);
  });

  it('refuses the zero guard and an intent prepareTypedIntent rejects', () => {
    expect(() => intentDigest('0x0000000000000000000000000000000000000000', goldenIntent)).toThrow('GUARD_UNDEPLOYED');
    expect(() => intentDigest(GUARD, { ...goldenIntent, amountInRaw: 0n })).toThrow('INVALID_INTENT_AMOUNT');
  });
});

describe('signIntent / recoverIntentSigner', () => {
  it('round-trips: the recovered signer is the signing account, over exactly intentDigest', async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const signature = await signIntent(account, GUARD, goldenIntent);
    expect(await recoverIntentSigner(GUARD, goldenIntent, signature)).toBe(account.address);
    expect(await recoverAddress({ hash: intentDigest(GUARD, goldenIntent), signature })).toBe(account.address);
  });

  it('recovers someone else for another guard or a changed field', async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const signature = await signIntent(account, GUARD, goldenIntent);
    expect(await recoverIntentSigner(GOLDEN_GUARD, goldenIntent, signature)).not.toBe(account.address);
    const bumped = { ...goldenIntent, amountOutMinimumRaw: goldenIntent.amountOutMinimumRaw + 1n };
    expect(await recoverIntentSigner(GUARD, bumped, signature)).not.toBe(account.address);
  });

  it('signs for PAPER_GUARD (the ecrecover precompile) so PAPER_VIRTUAL intents verify', async () => {
    expect(PAPER_GUARD).toBe('0x0000000000000000000000000000000000000001');
    const account = privateKeyToAccount(generatePrivateKey());
    const signature = await signIntent(account, PAPER_GUARD, goldenIntent);
    expect(await recoverIntentSigner(PAPER_GUARD, goldenIntent, signature)).toBe(account.address);
    expect(intentDigest(PAPER_GUARD, goldenIntent)).not.toBe(intentDigest(GUARD, goldenIntent));
  });

  it('rejects signatures the guard ECDSA.recover would reject, even where viem alone recovers them', async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const signature = await signIntent(account, GUARD, goldenIntent);
    const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
    const r = signature.slice(2, 66);
    const s = hexToBigInt(`0x${signature.slice(66, 130)}`);
    const v = Number.parseInt(signature.slice(130), 16);
    const highS = `0x${r}${numberToHex(N - s, { size: 32 }).slice(2)}${(v === 27 ? 28 : 27).toString(16)}` as Hex;
    const yParity = `0x${signature.slice(2, 130)}${(v - 27).toString(16).padStart(2, '0')}` as Hex;
    const digest = intentDigest(GUARD, goldenIntent);
    for (const bad of [highS, yParity]) {
      expect(await recoverAddress({ hash: digest, signature: bad })).toBe(account.address);
      await expect(recoverIntentSigner(GUARD, goldenIntent, bad)).rejects.toThrow('SIGNATURE_INVALID');
    }
    for (const bad of [signature.slice(0, 130), `${signature}00`, '0x', `0x${'zz'.repeat(65)}`]) {
      await expect(recoverIntentSigner(GUARD, goldenIntent, bad as Hex)).rejects.toThrow('SIGNATURE_INVALID');
    }
  });

  it('rejects r = 0, s = 0, r >= n and an off-curve r as SIGNATURE_INVALID, never a library error', async () => {
    const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
    const sig = (r: bigint, s: bigint) => `0x${numberToHex(r, { size: 32 }).slice(2)}${numberToHex(s, { size: 32 }).slice(2)}1b` as Hex;
    // r = 5 is in range, but 5^3 + 7 has no square root mod p: no curve point has that x.
    const offCurve = sig(5n, 1n);
    await expect(recoverAddress({ hash: intentDigest(GUARD, goldenIntent), signature: offCurve })).rejects.toThrow(/not on curve/);
    for (const bad of [sig(0n, 1n), sig(1n, 0n), sig(N, 1n), sig(N + 1n, 1n), offCurve]) {
      await expect(recoverIntentSigner(GUARD, goldenIntent, bad)).rejects.toThrow(/^SIGNATURE_INVALID$/);
    }
  });

  it('keeps the intent error code when the intent or guard itself is bad', async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const signature = await signIntent(account, GUARD, goldenIntent);
    await expect(recoverIntentSigner('0x0000000000000000000000000000000000000000', goldenIntent, signature)).rejects.toThrow('GUARD_UNDEPLOYED');
    await expect(recoverIntentSigner(GUARD, { ...goldenIntent, amountInRaw: 0n }, signature)).rejects.toThrow('INVALID_INTENT_AMOUNT');
  });
});

describe('intentToJson / intentFromJson', () => {
  const json = (): Record<string, unknown> => ({ ...intentToJson(goldenIntent) });

  it('round-trips through JSON text', () => {
    const text = JSON.stringify(intentToJson(goldenIntent));
    expect(JSON.parse(text)).toEqual(golden.message);
    expect(intentFromJson(JSON.parse(text))).toEqual(goldenIntent);
  });

  it('accepts the uint boundaries and lowercases bytes32', () => {
    const max64 = ((1n << 64n) - 1n).toString();
    const max256 = ((1n << 256n) - 1n).toString();
    const parsed = intentFromJson({
      ...json(),
      sessionId: max64,
      deadline: max64,
      quoteObservedAt: '0',
      amountInRaw: max256,
      policyVersion: 2 ** 32 - 1,
      evidenceHash: golden.message.evidenceHash.toUpperCase().replace('0X', '0x'),
    });
    expect(parsed.sessionId).toBe((1n << 64n) - 1n);
    expect(parsed.amountInRaw).toBe((1n << 256n) - 1n);
    expect(parsed.policyVersion).toBe(2 ** 32 - 1);
    expect(parsed.evidenceHash).toBe(golden.message.evidenceHash);
  });

  const over64 = (1n << 64n).toString();
  const over256 = (1n << 256n).toString();
  const cases: [string, unknown][] = [
    ['null', null],
    ['an array', [json()]],
    ['a string', JSON.stringify(json())],
    ['a missing field', (() => { const j = json(); delete j.evidenceHash; return j; })()],
    ['an extra field', { ...json(), note: 'x' }],
    ['a __proto__ key', JSON.parse(`{"__proto__":{"x":1},${JSON.stringify(json()).slice(1)}`)],
    ['a number where a decimal string is required', { ...json(), sessionId: 7 }],
    ['an unsafe number amount', { ...json(), amountInRaw: Number.MAX_SAFE_INTEGER + 2 }],
    ['a leading zero', { ...json(), intentNonce: '09' }],
    ['a negative', { ...json(), amountInRaw: '-1' }],
    ['a fraction', { ...json(), amountInRaw: '1.5' }],
    ['hex text in a decimal field', { ...json(), quoteBlockNumber: '0x10' }],
    ['an empty decimal', { ...json(), deadline: '' }],
    ['sessionId over uint64', { ...json(), sessionId: over64 }],
    ['quoteObservedAt over uint64', { ...json(), quoteObservedAt: over64 }],
    ['deadline over uint64', { ...json(), deadline: over64 }],
    ['amountOutMinimumRaw over uint256', { ...json(), amountOutMinimumRaw: over256 }],
    ['policyVersion as a string', { ...json(), policyVersion: '3' }],
    ['a fractional policyVersion', { ...json(), policyVersion: 1.5 }],
    ['a negative policyVersion', { ...json(), policyVersion: -1 }],
    ['policyVersion over uint32', { ...json(), policyVersion: 2 ** 32 }],
    ['direction 2', { ...json(), direction: 2 }],
    ['direction as a string', { ...json(), direction: '0' }],
    ['direction as a boolean', { ...json(), direction: false }],
    ['a short bytes32', { ...json(), quoteBlockHash: `0x${'ab'.repeat(31)}` }],
    ['a non-hex bytes32', { ...json(), strategyPolicyHash: `0x${'zz'.repeat(32)}` }],
    ['a bytes32 without 0x', { ...json(), evidenceHash: 'ab'.repeat(32) }],
  ];
  it.each(cases)('rejects %s', (_, value) => {
    expect(() => intentFromJson(value)).toThrow('INTENT_JSON_INVALID');
  });

  it('is typed as the interface pins it', () => {
    const j: TradeIntentJson = intentToJson(goldenIntent);
    expect(typeof j.sessionId).toBe('string');
    expect(typeof j.policyVersion).toBe('number');
    expect(j.direction).toBe(0);
  });
});
