import { readFileSync, existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  createPublicClient,
  createWalletClient,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  getAddress,
  http,
  parseAbiParameters,
  type Abi,
  type Address,
  type Hex,
  type Log,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { anchorAbi, encodeCommit, readAnchorLatest, readCommits } from '../../packages/chain/src/anchor.js';
import anchorJson from '../../contracts/abi/EvidenceAnchor.json';

const ANCHOR = getAddress('0x00000000000000000000000000000000000a11c0');
const ALICE = getAddress('0x00000000000000000000000000000000000000a1');
const h = (n: number): Hex => `0x${n.toString(16).padStart(64, '0')}`;

/** A Committed log built by hand, as a node would return it. */
function committedLog(o: { committer: Address; seq: bigint; head: Hex; prevHead: Hex; block: bigint; index: number; tx: Hex }) {
  const topics = encodeEventTopics({ abi: anchorAbi, eventName: 'Committed', args: { committer: o.committer, seq: o.seq } });
  const data = encodeAbiParameters(parseAbiParameters('bytes32 head, bytes32 prevHead'), [o.head, o.prevHead]);
  return {
    address: ANCHOR,
    topics,
    data,
    blockNumber: o.block,
    logIndex: o.index,
    transactionHash: o.tx,
    blockHash: h(999),
    transactionIndex: 0,
    removed: false,
  } as unknown as Log;
}

/** Canonical form: parseAbi omits internalType and false flags, and key and item order differ from forge's. */
const norm = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(norm);
  if (v && typeof v === 'object') {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>)
        .filter(([k, x]) => k !== 'internalType' && !(k === 'indexed' && x === false) && !(k === 'anonymous' && x === false))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, x]) => [k, norm(x)]),
    );
  }
  return v;
};
const shape = (abi: readonly unknown[]) =>
  JSON.stringify(
    (norm(abi) as { type: string; name?: string }[]).sort((a, b) => `${a.type}:${a.name}`.localeCompare(`${b.type}:${b.name}`)),
  );

describe('anchorAbi', () => {
  it('matches contracts/abi/EvidenceAnchor.json', () => {
    expect(shape(anchorAbi)).toBe(shape(anchorJson as unknown as Abi));
  });
});

describe('encodeCommit', () => {
  it('round-trips through the ABI', () => {
    const data = encodeCommit(h(42), 7n);
    const decoded = decodeFunctionData({ abi: anchorAbi, data });
    expect(decoded.functionName).toBe('commit');
    expect(decoded.args).toEqual([h(42), 7n]);
  });
});

describe('readAnchorLatest', () => {
  it('maps the tuple and passes the pinned block', async () => {
    const calls: Record<string, unknown>[] = [];
    const client = {
      readContract: async (a: Record<string, unknown>) => {
        calls.push(a);
        return [h(5), 9n] as const;
      },
    };
    const r = await readAnchorLatest(client as never, ANCHOR, ALICE, 123n);
    expect(r).toEqual({ head: h(5), seq: 9n });
    expect(calls[0]).toMatchObject({ address: ANCHOR, functionName: 'latest', args: [ALICE], blockNumber: 123n });
  });
});

describe('readCommits', () => {
  it('decodes logs, filters by committer topic and sorts by block then log index', async () => {
    const logs = [
      committedLog({ committer: ALICE, seq: 3n, head: h(3), prevHead: h(2), block: 20n, index: 1, tx: h(103) }),
      committedLog({ committer: ALICE, seq: 1n, head: h(1), prevHead: h(0), block: 10n, index: 4, tx: h(101) }),
      committedLog({ committer: ALICE, seq: 2n, head: h(2), prevHead: h(1), block: 20n, index: 0, tx: h(102) }),
    ];
    let seen: Record<string, unknown> | null = null;
    const client = {
      getLogs: async (a: Record<string, unknown>) => {
        seen = a;
        return logs;
      },
    };
    const out = await readCommits(client as never, ANCHOR, ALICE, 5n, 30n);
    expect(seen).toMatchObject({ address: ANCHOR, args: { committer: ALICE }, fromBlock: 5n, toBlock: 30n });
    expect(out.map((c) => c.seq)).toEqual([1n, 2n, 3n]);
    expect(out[1]).toEqual({ committer: ALICE, seq: 2n, head: h(2), prevHead: h(1), txHash: h(102), blockNumber: 20n });
  });

  it('skips pending logs', async () => {
    const base = committedLog({ committer: ALICE, seq: 1n, head: h(1), prevHead: h(0), block: 1n, index: 0, tx: h(1) });
    const pending = { ...base, blockNumber: null } as unknown as Log;
    const out = await readCommits({ getLogs: async () => [pending] } as never, ANCHOR, ALICE, 0n);
    expect(out).toEqual([]);
  });
});

// Optional: needs the local mainnet-fork Anvil, e.g. BASIS_ANVIL_URL=http://127.0.0.1:8546
const ANVIL = process.env.BASIS_ANVIL_URL;
const ARTIFACT = new URL('../../contracts/out/EvidenceAnchor.sol/EvidenceAnchor.json', import.meta.url);
describe.skipIf(!ANVIL || !existsSync(ARTIFACT))('EvidenceAnchor on the Anvil fork', () => {
  it('deploys, commits twice and reads both commits back', async () => {
    const artifact = JSON.parse(readFileSync(ARTIFACT, 'utf8')) as { bytecode: { object: Hex } };
    const account = privateKeyToAccount(generatePrivateKey());
    const transport = http(ANVIL!);
    const pub = createPublicClient({ transport });
    // A fresh key funded through Anvil's own cheat RPC; no existing key is used.
    await pub.request({ method: 'anvil_setBalance' as never, params: [account.address, '0xde0b6b3a7640000'] as never });
    const wallet = createWalletClient({ account, transport });
    const deployHash = await wallet.deployContract({ abi: anchorAbi, bytecode: artifact.bytecode.object, chain: null });
    const deployed = await pub.waitForTransactionReceipt({ hash: deployHash });
    const anchor = deployed.contractAddress!;

    const first = await wallet.sendTransaction({ to: anchor, data: encodeCommit(h(11), 5n), chain: null });
    await pub.waitForTransactionReceipt({ hash: first });
    const second = await wallet.sendTransaction({ to: anchor, data: encodeCommit(h(12), 9n), chain: null });
    const mined = await pub.waitForTransactionReceipt({ hash: second });

    expect(await readAnchorLatest(pub, anchor, account.address)).toEqual({ head: h(12), seq: 9n });
    const commits = await readCommits(pub, anchor, account.address, deployed.blockNumber, mined.blockNumber);
    expect(commits.map((c) => [c.seq, c.head, c.prevHead])).toEqual([
      [5n, h(11), h(0)],
      [9n, h(12), h(11)],
    ]);
  }, 60_000);
});
