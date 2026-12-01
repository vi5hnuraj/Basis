import { decodeEventLog, encodeFunctionData, parseAbi, parseAbiItem, type Address, type Hex, type PublicClient } from 'viem';

/** Fragments of contracts/abi/EvidenceAnchor.json (a test keeps them in step). */
export const anchorAbi = parseAbi([
  'function commit(bytes32 head, uint64 seq)',
  'function latest(address committer) view returns (bytes32 head, uint64 seq)',
  'event Committed(address indexed committer, uint64 indexed seq, bytes32 head, bytes32 prevHead)',
  'error ZeroHead()',
  'error SeqNotIncreasing(uint64 last, uint64 got)',
]);

const committedEvent = parseAbiItem(
  'event Committed(address indexed committer, uint64 indexed seq, bytes32 head, bytes32 prevHead)',
);

/** The committer's latest anchored head; (0x00..00, 0) when it never committed. Optionally pinned to a block. */
export async function readAnchorLatest(
  client: Pick<PublicClient, 'readContract'>,
  anchor: Address,
  committer: Address,
  blockNumber?: bigint,
): Promise<{ head: Hex; seq: bigint }> {
  const [head, seq] = await client.readContract({
    address: anchor,
    abi: anchorAbi,
    functionName: 'latest',
    args: [committer],
    blockNumber,
  });
  return { head, seq };
}

/** Calldata for commit(head, seq); send it with sendContractTx. */
export function encodeCommit(head: Hex, seq: bigint): Hex {
  return encodeFunctionData({ abi: anchorAbi, functionName: 'commit', args: [head, seq] });
}

export interface AnchorCommit {
  committer: Address;
  seq: bigint;
  head: Hex;
  prevHead: Hex;
  txHash: Hex;
  blockNumber: bigint;
}

/** Decoded Committed logs for one committer (filtered by its indexed topic), ordered by block then log index. */
export async function readCommits(
  client: Pick<PublicClient, 'getLogs'>,
  anchor: Address,
  committer: Address,
  fromBlock: bigint,
  toBlock?: bigint,
): Promise<AnchorCommit[]> {
  const logs = await client.getLogs({
    address: anchor,
    event: committedEvent,
    args: { committer },
    fromBlock,
    toBlock,
  });
  const rows: { commit: AnchorCommit; logIndex: number }[] = [];
  for (const log of logs) {
    // Pending logs have no position; a commit is only evidence once it is in a block.
    if (log.blockNumber === null || log.logIndex === null || log.transactionHash === null) continue;
    const { args } = decodeEventLog({ abi: anchorAbi, eventName: 'Committed', data: log.data, topics: log.topics });
    rows.push({
      logIndex: log.logIndex,
      commit: {
        committer: args.committer,
        seq: args.seq,
        head: args.head,
        prevHead: args.prevHead,
        txHash: log.transactionHash,
        blockNumber: log.blockNumber,
      },
    });
  }
  rows.sort((a, b) =>
    a.commit.blockNumber === b.commit.blockNumber
      ? a.logIndex - b.logIndex
      : a.commit.blockNumber < b.commit.blockNumber
        ? -1
        : 1,
  );
  return rows.map((r) => r.commit);
}
