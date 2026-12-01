// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// @title EvidenceAnchor
/// @notice Pins the head of an agent's hash-chained evidence log on-chain. No owner, no admin, no upgrade.
/// @dev What a commit proves: the log existed in exactly this form (every earlier record, in order) no later than
///      the block that included the commit. Each record names a block hash, so the log cannot predate that block
///      either: it was written after the block it cites existed. Anyone can recompute the chain from the published
///      records and compare it with the head committed here, so a quiet edit or a cut of the log is detectable.
///
///      What it does not prove: that the exchange snapshot inside a record (bid, ask, fetch time) is true. That
///      data is attested by the operator; the chain cannot see the exchange.
///
///      `head` is the hash of record number `seq` in the committer's log. State is kept per `msg.sender`, so one
///      committer can never overwrite or block another.
contract EvidenceAnchor {
    struct Commit {
        bytes32 head;
        uint64 seq;
    }

    /// @notice Emitted on every commit; `prevHead` is the committer's previous head (zero on the first commit).
    event Committed(address indexed committer, uint64 indexed seq, bytes32 head, bytes32 prevHead);

    error ZeroHead();
    error SeqNotIncreasing(uint64 last, uint64 got);

    mapping(address => Commit) private _latest;

    /// @notice Stores the caller's latest (head, seq). The first commit accepts any seq; later ones must strictly increase.
    function commit(bytes32 head, uint64 seq) external {
        if (head == bytes32(0)) revert ZeroHead();
        Commit memory prev = _latest[msg.sender];
        // prev.head is zero only before the first commit, because a zero head is never stored.
        if (prev.head != bytes32(0) && seq <= prev.seq) revert SeqNotIncreasing(prev.seq, seq);
        _latest[msg.sender] = Commit(head, seq);
        emit Committed(msg.sender, seq, head, prev.head);
    }

    /// @notice The committer's latest commit; (0, 0) if it never committed.
    function latest(address committer) external view returns (bytes32 head, uint64 seq) {
        Commit memory c = _latest[committer];
        return (c.head, c.seq);
    }
}
