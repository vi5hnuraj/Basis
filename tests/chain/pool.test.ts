import { describe, expect, it } from 'vitest';
import { getAddress } from 'viem';
import { HSK, makePoolQuote, poolPriceWad, quoteExactIn, readPool } from '../../packages/chain/src/pool.js';

const WAD = 10n ** 18n;

/** Integer square root (Newton), used to build a sqrtPriceX96 for a chosen price. */
const isqrt = (n: bigint): bigint => {
  if (n < 2n) return n;
  let x = n;
  let y = (x + 1n) / 2n;
  while (y < x) {
    x = y;
    y = (x + n / x) / 2n;
  }
  return x;
};
/** sqrtPriceX96 for a pool whose token0 is WHSK (18 dec) and token1 is USDT (6 dec). */
const sqrtForWhskToken0 = (priceWad: bigint) => isqrt((priceWad * (1n << 192n)) / 10n ** 30n);
/** sqrtPriceX96 for the mirrored pool: token0 is USDT, token1 is WHSK. */
const sqrtForUsdtToken0 = (priceWad: bigint) => isqrt((10n ** 30n * (1n << 192n)) / priceWad);

const close = (a: bigint, b: bigint, tolerance = 10n ** 6n) => (a > b ? a - b : b - a) <= tolerance;

describe('HSK constants', () => {
  it('come from the chain registry as valid checksummed addresses', () => {
    expect(HSK.chainId).toBe(177);
    expect(HSK.poolFee).toBe(3000);
    for (const key of ['WHSK', 'USDT', 'router', 'factory', 'quoter', 'pool'] as const) {
      expect(getAddress(HSK[key])).toBe(HSK[key]);
    }
    expect(HSK.WHSK).not.toBe(HSK.USDT);
    expect(HSK.rpcPrimary).toBe('https://mainnet.hsk.xyz');
  });
});

describe('poolPriceWad', () => {
  it.each([0.07966, 0.08, 0.0801, 1.0, 12.5])('recovers %s USDT per WHSK when WHSK is token0', (price) => {
    const want = BigInt(Math.round(price * 1e12)) * 10n ** 6n; // exact to 12 decimals
    expect(close(poolPriceWad(sqrtForWhskToken0(want)), want)).toBe(true);
  });

  it('recovers the same price when the pool is mirrored (USDT is token0)', () => {
    const want = 79660000000000000n; // 0.07966
    expect(close(poolPriceWad(sqrtForUsdtToken0(want), false), want, 10n ** 7n)).toBe(true);
  });

  it('rejects a zero price', () => {
    expect(() => poolPriceWad(0n)).toThrow('POOL_PRICE_INVALID');
  });
});

describe('readPool', () => {
  it('reads slot0 and liquidity at the requested block and derives the price', async () => {
    const calls: { fn: string; blockNumber?: bigint }[] = [];
    const sqrt = sqrtForWhskToken0(79660000000000000n);
    const client = {
      readContract: async (args: { functionName: string; blockNumber?: bigint }) => {
        calls.push({ fn: args.functionName, blockNumber: args.blockNumber });
        return args.functionName === 'slot0' ? [sqrt, -23_000, 0, 1, 1, 0, true] : 1_475_813_786_831_558_685n;
      },
    };
    const pool = await readPool(client as never, 30_847_473n);
    expect(pool.sqrtPriceX96).toBe(sqrt);
    expect(pool.tick).toBe(-23_000);
    expect(pool.liquidity).toBe(1_475_813_786_831_558_685n);
    expect(close(pool.priceWad, 79660000000000000n)).toBe(true);
    expect(calls.map((c) => c.fn).sort()).toEqual(['liquidity', 'slot0']);
    expect(calls.every((c) => c.blockNumber === 30_847_473n)).toBe(true);
  });

  it('refuses a pool with no liquidity', async () => {
    const client = {
      readContract: async (args: { functionName: string }) =>
        args.functionName === 'slot0' ? [sqrtForWhskToken0(WAD / 12n), 0, 0, 1, 1, 0, true] : 0n,
    };
    await expect(readPool(client as never)).rejects.toThrow('POOL_NO_LIQUIDITY');
  });
});

describe('quoteExactIn', () => {
  const seen: Record<string, unknown>[] = [];
  const client = {
    simulateContract: async (args: Record<string, unknown>) => {
      seen.push(args);
      return { result: [250_300_000_000_000_000_000n, 1n, 0, 82_600n] };
    },
  };

  it('asks QuoterV2 for a single-hop quote on the verified pool and returns amount and gas', async () => {
    seen.length = 0;
    const q = await quoteExactIn(client as never, HSK.USDT, HSK.WHSK, 20_000_000n, 30_847_473n);
    expect(q).toEqual({ amountOut: 250_300_000_000_000_000_000n, gasEstimate: 82_600n });
    const call = seen[0] as { address: string; functionName: string; args: unknown[]; blockNumber: bigint };
    expect(call.address).toBe(HSK.quoter);
    expect(call.functionName).toBe('quoteExactInputSingle');
    expect(call.blockNumber).toBe(30_847_473n);
    expect(call.args[0]).toEqual({
      tokenIn: HSK.USDT,
      tokenOut: HSK.WHSK,
      amountIn: 20_000_000n,
      fee: 3000,
      sqrtPriceLimitX96: 0n,
    });
  });

  it('rejects a zero amount and a zero quote', async () => {
    await expect(quoteExactIn(client as never, HSK.USDT, HSK.WHSK, 0n)).rejects.toThrow('QUOTE_AMOUNT_INVALID');
    const empty = { simulateContract: async () => ({ result: [0n, 0n, 0, 0n] }) };
    await expect(quoteExactIn(empty as never, HSK.USDT, HSK.WHSK, 1n)).rejects.toThrow('QUOTE_EMPTY');
  });
});

describe('makePoolQuote', () => {
  it('maps BUY to USDT -> WHSK and SELL to WHSK -> USDT', async () => {
    const pairs: [string, string][] = [];
    const client = {
      simulateContract: async (args: { args: [{ tokenIn: string; tokenOut: string }] }) => {
        pairs.push([args.args[0].tokenIn, args.args[0].tokenOut]);
        return { result: [5n, 0n, 0, 1n] };
      },
    };
    const quote = makePoolQuote(client as never);
    expect(await quote('BUY', 10n)).toBe(5n);
    expect(await quote('SELL', 10n)).toBe(5n);
    expect(pairs).toEqual([
      [HSK.USDT, HSK.WHSK],
      [HSK.WHSK, HSK.USDT],
    ]);
  });
});
