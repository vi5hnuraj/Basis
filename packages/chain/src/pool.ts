import { getAddress, parseAbi, type Address, type PublicClient } from 'viem';
import registry from '../../../config/chain-candidates.json';

/**
 * Verified HSK Chain (177) addresses, taken from config/chain-candidates.json so there is one source of truth.
 * The WHSK/USDT pool (fee 3000) is the only HSKSwap pool this project trades; WHSK is token0.
 */
export const HSK = {
  chainId: registry.chainId,
  rpcPrimary: registry.rpcPrimary,
  rpcSecondary: registry.rpcSecondaryCandidates[0] as string,
  WHSK: getAddress(registry.contracts.WHSK.address),
  USDT: getAddress(registry.contracts.USDT.address),
  router: getAddress(registry.contracts.router.address),
  factory: getAddress(registry.contracts.factory.address),
  quoter: getAddress(registry.contracts.quoter.address),
  pool: getAddress(registry.pool.address),
  poolFee: registry.pool.fee,
} as const;

const poolAbi = parseAbi([
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
  'function liquidity() view returns (uint128)',
]);

const quoterAbi = parseAbi([
  'function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)',
]);

const Q192 = 1n << 192n;

/**
 * USDT per WHSK as an 18-decimal fixed-point integer, from the pool's sqrtPriceX96.
 * WHSK has 18 decimals and USDT 6, so the raw token1/token0 ratio is scaled by 10^12.
 * This is the pool's marginal price: it ignores the fee and any price impact. Use a quote for execution.
 */
export function poolPriceWad(sqrtPriceX96: bigint, whskIsToken0 = true): bigint {
  if (sqrtPriceX96 <= 0n) throw Error('POOL_PRICE_INVALID');
  const squared = sqrtPriceX96 * sqrtPriceX96;
  return whskIsToken0 ? (squared * 10n ** 30n) / Q192 : (10n ** 30n * Q192) / squared;
}

export interface PoolState {
  sqrtPriceX96: bigint;
  tick: number;
  liquidity: bigint;
  /** USDT per WHSK, 18-decimal fixed point (marginal price). */
  priceWad: bigint;
}

/** Reads slot0 and liquidity, optionally pinned to a block so every number in one decision shares a block. */
export async function readPool(client: Pick<PublicClient, 'readContract'>, blockNumber?: bigint): Promise<PoolState> {
  const [slot0, liquidity] = await Promise.all([
    client.readContract({ address: HSK.pool, abi: poolAbi, functionName: 'slot0', blockNumber }),
    client.readContract({ address: HSK.pool, abi: poolAbi, functionName: 'liquidity', blockNumber }),
  ]);
  if (liquidity === 0n) throw Error('POOL_NO_LIQUIDITY');
  const [sqrtPriceX96, tick] = slot0;
  return { sqrtPriceX96, tick, liquidity, priceWad: poolPriceWad(sqrtPriceX96) };
}

export interface PoolQuote {
  amountOut: bigint;
  /** QuoterV2's estimate for the swap itself (the Guard wrapper adds more). */
  gasEstimate: bigint;
}

/** Exact-input single-hop quote on the verified pool. Includes the 0.30% fee and price impact. */
export async function quoteExactIn(
  client: Pick<PublicClient, 'simulateContract'>,
  tokenIn: Address,
  tokenOut: Address,
  amountIn: bigint,
  blockNumber?: bigint,
): Promise<PoolQuote> {
  if (amountIn <= 0n) throw Error('QUOTE_AMOUNT_INVALID');
  const { result } = await client.simulateContract({
    address: HSK.quoter,
    abi: quoterAbi,
    functionName: 'quoteExactInputSingle',
    args: [{ tokenIn, tokenOut, amountIn, fee: HSK.poolFee, sqrtPriceLimitX96: 0n }],
    blockNumber,
  });
  const [amountOut, , , gasEstimate] = result;
  if (amountOut <= 0n) throw Error('QUOTE_EMPTY');
  return { amountOut, gasEstimate };
}

/** A `Quote` function in the shape the strategy package expects: BUY is USDT -> WHSK, SELL is WHSK -> USDT. */
export function makePoolQuote(client: Pick<PublicClient, 'simulateContract'>, blockNumber?: bigint) {
  return async (direction: 'BUY' | 'SELL', amount: bigint): Promise<bigint> => {
    const [tokenIn, tokenOut] = direction === 'BUY' ? [HSK.USDT, HSK.WHSK] : [HSK.WHSK, HSK.USDT];
    return (await quoteExactIn(client, tokenIn, tokenOut, amount, blockNumber)).amountOut;
  };
}
