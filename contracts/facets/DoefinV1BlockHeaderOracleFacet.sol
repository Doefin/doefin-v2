// SPDX-License-Identifier: AGPL-3.0
// Based on Diamond Standard by Nick Mudge: https://github.com/mudgen/diamond-3-hardhat
// Uses shared logic from Gnosis Conditional Tokens Framework: https://github.com/gnosis/conditional-tokens-contracts

pragma solidity ^0.8.20;

import {Errors} from "../libraries/Errors.sol";
import {Events} from "../libraries/Events.sol";
import {LibDoefinStorage} from "../libraries/LibDoefinStorage.sol";
import {LibDiamond} from "../libraries/LibDiamond.sol";
import {LibDoefinBlockHeaderOracle} from "../libraries/LibDoefinBlockHeaderOracle.sol";
import {BlockHeaderUtils} from "../libraries/BlockHeaderUtils.sol";
import {LibOracleAdapter} from "../libraries/LibOracleAdapter.sol";
import {IDoefinBlockHeaderOracle} from "../interfaces/IDoefinBlockHeaderOracle.sol";

/**
 * @title DoefinV1BlockHeaderOracle
 * @dev The block header oracle is responsible for verifying new bitcoin block header
 * The contract is initialized with a buffer of 17 confirmed blocks on the bitcoin blockchain. Having a buffer of 17
 * blocks ensures that the contract has sufficient historical data to handle reorgs and validate a new chain
 * correctly.
 *
 * As new blocks are mined and confirmed, they are submitted to this contract for validation.
 *
 * Validating a block header is a critical part of maintaining the integrity and security of the bitcoin
 * block header oracle.
 * The contract uses the bitcoin consensus rules for validating a block header. The rules are specified as:
 * 1. Check Block Header Structure
 * 2. Verify the Previous Block Hash: Check that the hashPrevBlock field matches the hash of the previous block.
 *    This ensures the blockchain is properly linked and ordered.
 * 3. Validate the Timestamp: Check that the block’s timestamp is greater than the median of the previous 11 blocks.
 * 4. Validate the Proof of work: Calculate the hash of the block header using the double SHA-256 hashing algorithm
 *    and ensure it is less than the target specified by nBits.
 * 5. Verify the Difficulty Target (nBits): Ensure that the difficulty target (nBits) of the block matches the expected
 *    value. Difficulty is adjusted every 2016 blocks to maintain the 10-minute block interval.
 *
 * After validating the new block header, the contract dispatches the new difficulty to the Options Manager for
 * settlement
 */
/**
 * @title DoefinV1BlockHeaderOracleFacet
 * @author Doefin
 * @notice Diamond facet implementing Bitcoin block header validation and oracle functionality
 * @dev Validates Bitcoin block headers using consensus rules and maintains 17-block history buffer
 * @dev Provides trustless Bitcoin network data for prediction market settlement
 * @dev Uses ring buffer storage pattern for gas-efficient block header management
 *
 * @notice Block header validation process:
 * 1. Check Block Header Structure: Validate field formats and ranges
 * 2. Verify Previous Block Hash: Ensure proper blockchain linkage
 * 3. Validate Timestamp: Must be greater than median of previous 11 blocks
 * 4. Validate Proof of Work: Double SHA-256 hash must be below target
 * 5. Verify Difficulty Target: nBits must match expected difficulty adjustment
 *
 * @dev After validation, triggers condition settlement for prediction markets
 */
contract DoefinV1BlockHeaderOracle is IDoefinBlockHeaderOracle {
    /**
     * @notice Initializes the block header oracle with historical Bitcoin block data
     * @dev Must be called during diamond deployment before oracle can accept new blocks
     * @dev Populates 17-block ring buffer to provide sufficient historical context
     * @dev Prevents re-initialization once currentBlockHeight is set
     * @param initialBlockHistory Array of exactly 17 consecutive Bitcoin block headers
     * @param initialBlockHeight The block number of the first header in the array
     * @custom:reverts LibDiamond.NotContractOwner if the caller is not the Diamond owner
     * @custom:reverts AlreadyInitialized if oracle has already been initialized
     * @custom:reverts BlockHeaderOracle_InvalidInitialHistoryLength if not exactly 17 headers
     * @custom:reverts BlockHeaderOracle_PrevBlockHashMismatch if the headers are not one linked chain
     * @custom:reverts BlockHeaderOracle_InvalidBlockHash / InvalidTargetNBits if a header lacks valid proof of work
     * @custom:security ORC-008 — owner-only, and the seed must be a linked, proof-of-work-valid chain:
     *      every later header is checked against it, so whoever seeds the oracle defines it.
     *      The seed's timestamps are recorded in `blockHeightToTimestamp` so the median-time
     *      and retarget rules can read them.
     * @custom:security DOE-02 — a seed that does not contain the first block of the tip's 2016-block
     *      difficulty period must be followed by {recordPeriodStart}. Without that timestamp the
     *      first period boundary cannot be verified and the oracle stops there.
     * @custom:gas High initial cost due to 17 block header storage writes
     */
    function initializeBlockHeaderOracle(LibDoefinStorage.BlockHeader[] calldata initialBlockHistory, uint256 initialBlockHeight) external {
        LibDiamond.enforceIsContractOwner();
        LibDoefinStorage.AppStorage storage ds = LibDoefinStorage.appStorage();

        // Prevent re-initialization
        if (ds.blockHeaderOracleStorage.currentBlockHeight != 0) {
            revert Errors.AlreadyInitialized();
        }

        if (initialBlockHistory.length != LibDoefinStorage.NUM_OF_BLOCK_HEADERS) {
            revert Errors.BlockHeaderOracle_InvalidInitialHistoryLength();
        }

        bytes32 prevBlockHash = bytes32(0);
        for (uint256 i = 0; i < initialBlockHistory.length; ++i) {
            LibDoefinStorage.BlockHeader memory blockHeader = initialBlockHistory[i];
            blockHeader.blockHash = BlockHeaderUtils.calculateBlockHash(blockHeader);
            blockHeader.blockNumber = initialBlockHeight + i;

            if (i > 0 && blockHeader.prevBlockHash != prevBlockHash) {
                revert Errors.BlockHeaderOracle_PrevBlockHashMismatch();
            }
            if (!BlockHeaderUtils.meetsOwnTarget(blockHeader)) {
                revert Errors.BlockHeaderOracle_InvalidBlockHash();
            }
            prevBlockHash = blockHeader.blockHash;

            ds.blockHeaderOracleStorage.blockHeaders[i] = blockHeader;
            ds.oracleAdapterStorage.blockHeightToTimestamp[blockHeader.blockNumber] = blockHeader.timestamp;
            ds.oracleAdapterStorage.timestampToBlockHeight[blockHeader.timestamp] = blockHeader.blockNumber;
        }

        ds.blockHeaderOracleStorage.nextBlockIndex = 0;
        ds.blockHeaderOracleStorage.currentBlockHeight = initialBlockHeight + LibDoefinStorage.NUM_OF_BLOCK_HEADERS - 1;
    }

    /// @inheritdoc IDoefinBlockHeaderOracle
    /// @dev DOE-02: a seed of 17 headers rarely contains the first block of its difficulty period,
    ///      whose timestamp Bitcoin's retarget rule needs at the next boundary. The header must carry
    ///      the period's nBits (compared with a stored header of the same period) and valid proof of
    ///      work for it. The 80-byte header does not contain its height, so the contract cannot prove
    ///      that the header belongs to `blockNumber`: check the hash for that height against
    ///      independent sources before sending. The record is write-once, so a period start the
    ///      oracle observed itself can never be replaced.
    function recordPeriodStart(LibDoefinStorage.BlockHeader calldata periodStartHeader) external {
        LibDiamond.enforceIsContractOwner();
        LibDoefinStorage.AppStorage storage ds = LibDoefinStorage.appStorage();

        uint256 height = periodStartHeader.blockNumber;
        uint256 tip = ds.blockHeaderOracleStorage.currentBlockHeight;
        if (tip == 0 || height > tip || height % BlockHeaderUtils.DIFFICULTY_ADJUSTMENT_INTERVAL != 0) {
            revert Errors.BlockHeaderOracle_InvalidPeriodStart();
        }
        if (ds.oracleAdapterStorage.blockHeightToTimestamp[height] != 0) {
            revert Errors.BlockHeaderOracle_PeriodStartAlreadyRecorded();
        }

        // nBits is constant inside a period, so any stored header of the same period gives its value.
        uint256 lastOfPeriod = height + BlockHeaderUtils.DIFFICULTY_ADJUSTMENT_INTERVAL - 1;
        uint32 periodBits = LibDoefinBlockHeaderOracle.getBlockHeaderByNumber(lastOfPeriod < tip ? lastOfPeriod : tip).nBits;
        if (periodStartHeader.nBits != periodBits) revert Errors.BlockHeaderOracle_UnexpectedDifficulty();

        LibDoefinStorage.BlockHeader memory header = periodStartHeader;
        header.blockHash = BlockHeaderUtils.calculateBlockHash(header);
        if (!BlockHeaderUtils.meetsOwnTarget(header)) revert Errors.BlockHeaderOracle_InvalidBlockHash();

        ds.oracleAdapterStorage.blockHeightToTimestamp[height] = header.timestamp;
        emit Events.PeriodStartRecorded(height, header.blockHash, header.timestamp);
    }

    /// @inheritdoc IDoefinBlockHeaderOracle
    function submitNextBlock(LibDoefinStorage.BlockHeader calldata _newBlockHeader) external {
        LibDoefinStorage.AppStorage storage ds = LibDoefinStorage.appStorage();
        LibDoefinStorage.BlockHeader memory newBlockHeader = _newBlockHeader;
        newBlockHeader.blockHash = BlockHeaderUtils.calculateBlockHash(newBlockHeader);
        newBlockHeader.blockNumber = ++ds.blockHeaderOracleStorage.currentBlockHeight;

        LibDoefinStorage.BlockHeader memory currentBlockHeader = getLatestBlockHeader();
        _verifyBlockHeader(currentBlockHeader, newBlockHeader);

        ds.blockHeaderOracleStorage.blockHeaders[ds.blockHeaderOracleStorage.nextBlockIndex] = newBlockHeader;
        ds.blockHeaderOracleStorage.nextBlockIndex = (ds.blockHeaderOracleStorage.nextBlockIndex + 1) % LibDoefinStorage.NUM_OF_BLOCK_HEADERS;

        emit Events.BlockSubmitted(newBlockHeader.blockHash, newBlockHeader.timestamp);

        _settleCondition();
    }

    /// @inheritdoc IDoefinBlockHeaderOracle
    /// @dev Reorg replay: `_findForkPoint` locates the first header's parent in the ring
    ///      buffer (fork height `f`, depth `d = currentBlockHeight - f`, `0 <= d <= 16`),
    ///      the pointer and height are rewound to `f`, and `_applyChain` overwrites the
    ///      slots after it. The rewind uses the wrap-safe idiom
    ///      `(nextBlockIndex + NUM_OF_BLOCK_HEADERS - d) % NUM_OF_BLOCK_HEADERS`.
    ///      SCRUM-521: the previous checked left-to-right form
    ///      `nextBlockIndex + forkHeight - currentBlockHeight` underflowed (Panic 0x11)
    ///      whenever `nextBlockIndex <= d`, which froze the Base-mainnet oracle on an
    ///      orphaned block on 2026-09-15.
    /// @custom:reverts BlockHeaderOracle_CannotFindForkPoint if the first header's parent is
    ///      not in the buffer or its `blockNumber` is not the parent's height + 1
    /// @dev ORC-001: the branch must carry strictly more proof of work than the stored blocks it
    ///      replaces (Bitcoin's most-work rule; a tie keeps the current chain). Counting blocks let a
    ///      longer branch of easier-target headers displace the real chain.
    /// @custom:reverts BlockHeaderOracle_EmptyBatch if `newBlockHeaders` is empty (ORC-011)
    /// @custom:reverts BlockHeaderOracle_NewChainNotLonger if the branch's work does not exceed the
    ///      work of the stored blocks above `f`
    /// @custom:reverts BlockHeaderOracle_PrevBlockHashMismatch, BlockHeaderOracle_InvalidTimestamp,
    ///      BlockHeaderOracle_TimestampTooNew, BlockHeaderOracle_UnexpectedDifficulty,
    ///      BlockHeaderOracle_PeriodStartMissing, BlockHeaderOracle_MissingAncestorTimestamp,
    ///      BlockHeaderOracle_InvalidTargetNBits or BlockHeaderOracle_InvalidBlockHash from
    ///      `_verifyBlockHeader` on any header of the batch
    function submitBatchBlocks(LibDoefinStorage.BlockHeader[] calldata newBlockHeaders) external {
        if (newBlockHeaders.length == 0) revert Errors.BlockHeaderOracle_EmptyBatch();
        LibDoefinStorage.AppStorage storage ds = LibDoefinStorage.appStorage();
        LibDoefinStorage.BlockHeader memory latestBlockHeaderInBatch = newBlockHeaders[newBlockHeaders.length - 1];
        uint256 forkHeight = _findForkPoint(newBlockHeaders[0]);

        if (_branchWork(newBlockHeaders) <= _storedWorkAbove(forkHeight)) {
            revert Errors.BlockHeaderOracle_NewChainNotLonger();
        }

        if (forkHeight < ds.blockHeaderOracleStorage.currentBlockHeight) {
            emit Events.BlockReorged(latestBlockHeaderInBatch.merkleRootHash);
        }

        // SCRUM-521: rewind by `depth` slots. `_findForkPoint` only returns fork points inside
        // the buffer, so `depth <= NUM_OF_BLOCK_HEADERS - 1`; adding the buffer size before
        // subtracting keeps every intermediate value non-negative in checked math — the same
        // idiom `_findForkPoint` and `LibDoefinBlockHeaderOracle.getBlockHeaderByNumber` use.
        uint256 numHeaders = LibDoefinStorage.NUM_OF_BLOCK_HEADERS;
        uint256 depth = ds.blockHeaderOracleStorage.currentBlockHeight - forkHeight; // 0 on a plain extension

        LibDoefinStorage.BlockHeader memory prevBlockHeader = depth == 0
            ? getLatestBlockHeader()
            : ds.blockHeaderOracleStorage.blockHeaders[
                (ds.blockHeaderOracleStorage.nextBlockIndex + numHeaders - depth - 1) % numHeaders
            ];

        ds.blockHeaderOracleStorage.nextBlockIndex =
            (ds.blockHeaderOracleStorage.nextBlockIndex + numHeaders - depth) % numHeaders;
        ds.blockHeaderOracleStorage.currentBlockHeight = forkHeight;

        _applyChain(prevBlockHeader, newBlockHeaders);
    }

    /// @inheritdoc IDoefinBlockHeaderOracle
    function medianBlockTime() public view returns (uint256) {
        return _medianTimePast(LibDoefinStorage.appStorage().blockHeaderOracleStorage.currentBlockHeight + 1);
    }

    /**
     * @dev Median timestamp of the 11 canonical blocks before `height` (Bitcoin's median-time-past).
     * @dev ORC-007: read by height from `blockHeightToTimestamp` — written for every applied header
     *      and rewritten on a reorg replay — instead of the last 11 ring slots. After a rewind of
     *      depth >= 7 those slots wrapped into the orphaned branch, so the median was taken over the
     *      wrong blocks and a canonical replacement chain could be rejected.
     * @dev DOE-05: all 11 timestamps must be recorded. A height before the seed read as zero and
     *      pulled the median down, so a replay over the first seeded blocks could accept a timestamp
     *      Bitcoin rejects. A replacement branch can therefore start at the 12th seeded block at the
     *      earliest; seed the oracle behind Bitcoin's tip so that no realistic reorg reaches that far.
     * @custom:reverts BlockHeaderOracle_MissingAncestorTimestamp if one of the 11 is not recorded
     */
    function _medianTimePast(uint256 height) internal view returns (uint256) {
        LibDoefinStorage.AppStorage storage ds = LibDoefinStorage.appStorage();
        if (height < LibDoefinStorage.NUM_OF_TIMESTAMPS) revert Errors.BlockHeaderOracle_MissingAncestorTimestamp(0);
        // Solidity zero-initializes fixed-size memory arrays; the loop below fills every
        // slot deterministically before `BlockHeaderUtils.median` reads any element.
        // slither-disable-next-line uninitialized-local
        uint256[11] memory timestamps;
        for (uint256 i = 0; i < 11; ++i) {
            uint256 timestamp = ds.oracleAdapterStorage.blockHeightToTimestamp[height - 1 - i];
            if (timestamp == 0) revert Errors.BlockHeaderOracle_MissingAncestorTimestamp(height - 1 - i);
            timestamps[i] = timestamp;
        }
        return BlockHeaderUtils.median(timestamps);
    }

    /// @inheritdoc IDoefinBlockHeaderOracle
    /// @dev SCRUM-234 (dead-code A-10) — body routed through
    ///      {LibDoefinBlockHeaderOracle.getLatestBlockHeader} (single source of truth).
    ///      Pure refactor — observable behaviour unchanged, including the silent return
    ///      of the zero-valued slot when the oracle has not been initialised.
    function getLatestBlockHeader() public view returns (LibDoefinStorage.BlockHeader memory) {
        return LibDoefinBlockHeaderOracle.getLatestBlockHeader();
    }

    /**
     * @dev Settle orders in the order book for every new bloc number
     */
    function _settleCondition() internal {
        LibOracleAdapter.settleCondition();
    }

    /**
     * @dev Apply a series of new block headers to the chain
     * @param newBlockHeaders The block headers to apply
     */
    function _applyChain(LibDoefinStorage.BlockHeader memory prevBlockHeader, LibDoefinStorage.BlockHeader[] memory newBlockHeaders) internal {
        for (uint256 i = 0; i < newBlockHeaders.length; i++) {
            LibDoefinStorage.AppStorage storage ds = LibDoefinStorage.appStorage();
            LibDoefinStorage.BlockHeader memory newBlockHeader = newBlockHeaders[i];
            newBlockHeader.blockHash = BlockHeaderUtils.calculateBlockHash(newBlockHeader);
            newBlockHeader.blockNumber = ++ds.blockHeaderOracleStorage.currentBlockHeight;

            _verifyBlockHeader(prevBlockHeader, newBlockHeader);
            prevBlockHeader = newBlockHeader;

            ds.blockHeaderOracleStorage.blockHeaders[ds.blockHeaderOracleStorage.nextBlockIndex] = newBlockHeader;
            ds.blockHeaderOracleStorage.nextBlockIndex = (ds.blockHeaderOracleStorage.nextBlockIndex + 1) % LibDoefinStorage.NUM_OF_BLOCK_HEADERS;

            emit Events.BlockSubmitted(newBlockHeader.blockHash, newBlockHeader.timestamp);

            // Settlement call after each block is applied
            _settleCondition();
        }
    }

    /**
     * @dev Find the fork point where the new chain diverges from the current chain
     * @param newBlockHeader The first header of the new chain
     * @return The height of the fork point
     */
    function _findForkPoint(LibDoefinStorage.BlockHeader calldata newBlockHeader) internal view returns (uint256) {
        LibDoefinStorage.AppStorage storage ds = LibDoefinStorage.appStorage();
        for (uint256 i = 0; i < LibDoefinStorage.NUM_OF_BLOCK_HEADERS; i++) {
            uint256 index = (ds.blockHeaderOracleStorage.nextBlockIndex + LibDoefinStorage.NUM_OF_BLOCK_HEADERS - i - 1) %
                LibDoefinStorage.NUM_OF_BLOCK_HEADERS;
            if (ds.blockHeaderOracleStorage.blockHeaders[index].blockHash == newBlockHeader.prevBlockHash) {
                uint256 parentHeight = ds.blockHeaderOracleStorage.currentBlockHeight - i;
                uint256 expectedNewBlockHeight = parentHeight + 1;

                // Validate that the user-supplied block number matches expected height
                if (newBlockHeader.blockNumber != expectedNewBlockHeight) {
                    revert Errors.BlockHeaderOracle_CannotFindForkPoint();
                }

                return parentHeight;
            }
        }

        // If no parent found in our buffer, reject the submission
        // This prevents manipulation via arbitrary block numbers
        revert Errors.BlockHeaderOracle_CannotFindForkPoint();
    }

    /// @notice Verifies a single block header against consensus rules
    /// @dev `newBlockHeader.blockNumber` must already be set to its height.
    /// @custom:security ORC-001 / ORC-002 / ORC-010 — Bitcoin Core's header rules:
    ///      linkage; timestamp strictly above the median of the previous 11 blocks and at most
    ///      2 h ahead of the chain's clock; nBits equal to the parent's inside a difficulty period
    ///      and equal to the retarget result at a period boundary; proof of work against the
    ///      header's OWN target. Checking the hash against the parent's target while never
    ///      checking the new nBits let one block of real work declare an arbitrary easy target
    ///      for every block after it (ORC-001), and rejected the honest first block after a
    ///      downward retarget whenever its hash fell between the old and new target (ORC-002).
    /// @param prevBlockHeader The previous block header
    /// @param newBlockHeader The new block header to verify
    function _verifyBlockHeader(
        LibDoefinStorage.BlockHeader memory prevBlockHeader,
        LibDoefinStorage.BlockHeader memory newBlockHeader
    ) internal view {
        if (newBlockHeader.prevBlockHash != prevBlockHeader.blockHash) {
            revert Errors.BlockHeaderOracle_PrevBlockHashMismatch();
        }

        if (newBlockHeader.timestamp <= _medianTimePast(newBlockHeader.blockNumber)) {
            revert Errors.BlockHeaderOracle_InvalidTimestamp();
        }
        // Bitcoin's own rule is relative to wall-clock time; block.timestamp is the chain's clock.
        // slither-disable-next-line timestamp
        if (newBlockHeader.timestamp > block.timestamp + BlockHeaderUtils.MAX_FUTURE_BLOCK_TIME) {
            revert Errors.BlockHeaderOracle_TimestampTooNew();
        }

        _verifyDifficulty(prevBlockHeader, newBlockHeader);

        if (!BlockHeaderUtils.meetsOwnTarget(newBlockHeader)) {
            revert Errors.BlockHeaderOracle_InvalidBlockHash();
        }
    }

    /**
     * @dev Bitcoin's difficulty rule. Inside a 2016-block period nBits must equal the parent's.
     *      At a period boundary it must equal `CalculateNextWorkRequired` over the closing period,
     *      whose first timestamp is read from `blockHeightToTimestamp`. The oracle records it for every
     *      period it has followed from the start; after a mid-period seed the owner supplies it with
     *      {recordPeriodStart}. Without it the boundary is refused (DOE-02): Bitcoin's 4x clamp alone
     *      let a single mined header choose the difficulty of the whole next period.
     * @custom:reverts BlockHeaderOracle_UnexpectedDifficulty if nBits is not the required value
     * @custom:reverts BlockHeaderOracle_PeriodStartMissing if the closing period's first timestamp is unknown
     * @custom:reverts BlockHeaderOracle_InvalidTargetNBits if the parent's nBits is not a valid encoding
     */
    function _verifyDifficulty(
        LibDoefinStorage.BlockHeader memory prevBlockHeader,
        LibDoefinStorage.BlockHeader memory newBlockHeader
    ) internal view {
        uint256 height = newBlockHeader.blockNumber;
        if (height % BlockHeaderUtils.DIFFICULTY_ADJUSTMENT_INTERVAL != 0) {
            if (newBlockHeader.nBits != prevBlockHeader.nBits) revert Errors.BlockHeaderOracle_UnexpectedDifficulty();
            return;
        }

        uint256 periodStart = height - BlockHeaderUtils.DIFFICULTY_ADJUSTMENT_INTERVAL;
        uint256 periodStartTime = LibDoefinStorage.appStorage().oracleAdapterStorage.blockHeightToTimestamp[periodStart];
        if (periodStartTime == 0) revert Errors.BlockHeaderOracle_PeriodStartMissing(periodStart);

        uint256 expected = BlockHeaderUtils.nextPeriodTarget(
            BlockHeaderUtils.decodeCompactStrict(prevBlockHeader.nBits),
            periodStartTime,
            prevBlockHeader.timestamp
        );
        if (newBlockHeader.nBits != BlockHeaderUtils.encodeCompact(expected)) {
            revert Errors.BlockHeaderOracle_UnexpectedDifficulty();
        }
    }

    /// @dev Total declared work of a submitted branch (saturating: a crafted tiny target cannot overflow).
    function _branchWork(LibDoefinStorage.BlockHeader[] calldata headers) internal pure returns (uint256 total) {
        for (uint256 i = 0; i < headers.length; ++i) {
            uint256 w = BlockHeaderUtils.blockWork(BlockHeaderUtils.decodeCompactStrict(headers[i].nBits));
            total = total > type(uint256).max - w ? type(uint256).max : total + w;
        }
    }

    /// @dev Total work of the stored blocks above `forkHeight` — the blocks a reorg would replace.
    function _storedWorkAbove(uint256 forkHeight) internal view returns (uint256 total) {
        uint256 currentHeight = LibDoefinStorage.appStorage().blockHeaderOracleStorage.currentBlockHeight;
        for (uint256 h = forkHeight + 1; h <= currentHeight; ++h) {
            LibDoefinStorage.BlockHeader memory stored = LibDoefinBlockHeaderOracle.getBlockHeaderByNumber(h);
            uint256 w = BlockHeaderUtils.blockWork(BlockHeaderUtils.decodeCompactStrict(stored.nBits));
            total = total > type(uint256).max - w ? type(uint256).max : total + w;
        }
    }

    // ========================================
    // GETTER METHODS
    // ========================================

    /// @notice Get the current block height (latest block number)
    /// @return The current block height
    function getCurrentBlockHeight() external view returns (uint256) {
        return LibDoefinStorage.appStorage().blockHeaderOracleStorage.currentBlockHeight;
    }

    /// @notice Get the next index in the ring buffer.
    /// @dev SCRUM-234 — routed through {LibDoefinBlockHeaderOracle.getNextBlockIndex}.
    function getNextBlockIndex() external view returns (uint256) {
        return LibDoefinBlockHeaderOracle.getNextBlockIndex();
    }

    /// @notice Get a block header at a specific index in the ring buffer.
    /// @dev SCRUM-234 — routed through {LibDoefinBlockHeaderOracle.getBlockHeaderAt}.
    function getBlockHeaderAt(uint256 index) external view returns (LibDoefinStorage.BlockHeader memory) {
        return LibDoefinBlockHeaderOracle.getBlockHeaderAt(index);
    }

    /// @notice Get a block header by Bitcoin block number.
    /// @dev SCRUM-234 — routed through {LibDoefinBlockHeaderOracle.getBlockHeaderByNumber}.
    function getBlockHeaderByNumber(uint256 blockNumber) external view returns (LibDoefinStorage.BlockHeader memory) {
        return LibDoefinBlockHeaderOracle.getBlockHeaderByNumber(blockNumber);
    }

    /// @notice Get all block headers currently in the ring buffer.
    /// @dev SCRUM-234 — routed through {LibDoefinBlockHeaderOracle.getAllBlockHeaders}.
    function getAllBlockHeaders() external view returns (LibDoefinStorage.BlockHeader[] memory) {
        return LibDoefinBlockHeaderOracle.getAllBlockHeaders();
    }

    /// @notice Get the buffer size (number of blocks stored)
    /// @return The maximum number of blocks in the buffer
    function getBufferSize() external pure returns (uint256) {
        return LibDoefinStorage.NUM_OF_BLOCK_HEADERS;
    }

    /// @notice Get the median timestamps buffer size
    /// @return The number of blocks used for median calculation
    function getMedianBufferSize() external pure returns (uint256) {
        return LibDoefinStorage.NUM_OF_TIMESTAMPS;
    }
}
