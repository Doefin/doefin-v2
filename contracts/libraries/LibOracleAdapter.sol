// SPDX-License-Identifier: AGPL-3.0
// Based on Diamond Standard by Nick Mudge: https://github.com/mudgen/diamond-3-hardhat
// Uses shared logic from Gnosis Conditional Tokens Framework: https://github.com/gnosis/conditional-tokens-contracts

pragma solidity ^0.8.20;

import {Errors} from "./Errors.sol";
import {Events} from "./Events.sol";
import {LibDoefinStorage} from "./LibDoefinStorage.sol";
import {LibQuestionStorage} from "./LibQuestionStorage.sol";
import {BlockHeaderUtils} from "./BlockHeaderUtils.sol";
import {LibCTFCondition} from "./LibCTFCondition.sol";

/// @title LibOracleAdapter
/// @notice Coordinates resolution of Bitcoin difficulty conditions
/// @dev Called by BlockHeaderOracle after each block submission
library LibOracleAdapter {
    /// @notice Most questions (all block-keyed types together) that may settle at one height.
    /// @dev ORC-009: every question settling at a height is resolved inside the transaction that
    ///      submits that header, so an unbounded list can push the header past the per-transaction
    ///      gas cap (Base: 2^24) and freeze the oracle. Measured per-question settlement cost is
    ///      ~81k gas (threshold) to ~172k gas (ten-bucket range / duration), so 25 questions take
    ///      < 4.3M gas and a reorg replay settling three such heights still fits one transaction.
    uint256 internal constant MAX_QUESTIONS_PER_SETTLEMENT_BLOCK = 25;

    // ========================================
    // QUESTION CREATION FUNCTIONS
    // ========================================

    /// @dev ORC-009 — revert once `settlementBlock` already holds the maximum number of questions.
    function _enforceSettlementCapacity(LibDoefinStorage.AppStorage storage ds, uint256 settlementBlock) private view {
        uint256 queued = ds.oracleAdapterStorage.blockToThresholdQuestions[settlementBlock].length +
            ds.oracleAdapterStorage.blockToRangeQuestions[settlementBlock].length +
            ds.oracleAdapterStorage.blockToDurationQuestions[settlementBlock].length;
        if (queued >= MAX_QUESTIONS_PER_SETTLEMENT_BLOCK) {
            revert Errors.OracleAdapter_SettlementBlockFull(settlementBlock);
        }
    }

    /// @dev DOE-13 — record when the condition's outcome becomes public and where its question waits.
    /// @param cutoffBlock Height whose header decides the outcome
    /// @param settlementBlock Height at which the question resolves (> `cutoffBlock`)
    function _recordQuestion(
        bytes32 conditionId,
        LibDoefinStorage.QuestionType questionType,
        uint256 cutoffBlock,
        uint256 settlementBlock
    ) private {
        if (settlementBlock > type(uint64).max) revert Errors.ValueOutOfRange();
        LibQuestionStorage.questionStorage().records[conditionId] = LibQuestionStorage.QuestionRecord({
            tradingCutoffBlock: uint64(cutoffBlock),
            settlementBlock: uint64(settlementBlock),
            questionType: questionType
        });
    }

    /// @notice Height whose header decides the difficulty at `targetBlockHeight`: the last block of the
    ///         2016-block period before the one that contains it.
    /// @dev Bitcoin computes a period's difficulty from the previous period's first and last
    ///      timestamps. Creation refuses a target whose period has begun (ORC-006), so the target's
    ///      period index is at least 1 and the subtraction cannot underflow.
    function _difficultyDecidingBlock(uint256 targetBlockHeight) private pure returns (uint256) {
        return targetBlockHeight - (targetBlockHeight % BlockHeaderUtils.DIFFICULTY_ADJUSTMENT_INTERVAL) - 1;
    }

    /**
     * @notice Reverts once the header that decides the condition's outcome has been accepted
     * @dev DOE-13 trading cutoff. Policy, enforced for every order of `matchOrders` and `fillOrder`:
     *        - DifficultyThreshold / DifficultyRange: the last block of the period before the target's;
     *        - MiningDuration: the end block, `startBlockHeight + blockCount`;
     *        - no cutoff for conditions without a question record (created with an external resolver,
     *          or before this rule existed).
     *      The cutoff applies to settlement, whenever the orders were agreed: the Diamond cannot
     *      verify an off-chain matching time, so a match not settled by then is refused. It follows
     *      the ORACLE's height, which lags Bitcoin. The operator must stop matching earlier, at a
     *      margin before the deciding block; this check is the backstop.
     * @param conditionId The condition the order trades
     * @custom:reverts TradingCutoffReached if the oracle has reached the deciding block
     */
    function enforceTradingOpen(bytes32 conditionId) internal view {
        uint256 cutoffBlock = LibQuestionStorage.questionStorage().records[conditionId].tradingCutoffBlock;
        if (cutoffBlock == 0) return;
        if (LibDoefinStorage.appStorage().blockHeaderOracleStorage.currentBlockHeight >= cutoffBlock) {
            revert Errors.TradingCutoffReached(conditionId, cutoffBlock);
        }
    }

    /// @notice Create a DifficultyThreshold question
    /// @param questionId Unique question identifier
    /// @param conditionId Associated CTF condition ID
    /// @param threshold Difficulty threshold value
    /// @param targetBlockHeight Block height to measure difficulty at
    function createDifficultyThresholdQuestion(bytes32 questionId, bytes32 conditionId, uint256 threshold, uint256 targetBlockHeight) internal {
        LibDoefinStorage.AppStorage storage ds = LibDoefinStorage.appStorage();

        // Apply settlement delay
        uint256 settlementBlock = targetBlockHeight + LibDoefinStorage.SETTLEMENT_DELAY;

        _enforceSettlementCapacity(ds, settlementBlock);
        _recordQuestion(
            conditionId,
            LibDoefinStorage.QuestionType.DifficultyThreshold,
            _difficultyDecidingBlock(targetBlockHeight),
            settlementBlock
        );

        // Register question
        ds.oracleAdapterStorage.blockToThresholdQuestions[settlementBlock].push(
            LibDoefinStorage.DifficultyThresholdQuestion({
                questionId: questionId,
                conditionId: conditionId,
                threshold: threshold,
                targetBlockHeight: targetBlockHeight
            })
        );

        // Update stats
        ds.oracleAdapterStorage.totalQuestionsCreated++;

        // Emit generic event
        emit Events.QuestionCreated(questionId, conditionId, LibDoefinStorage.QuestionType.DifficultyThreshold, settlementBlock, msg.sender);

        // Emit specialized event with all question parameters
        emit Events.DifficultyThresholdQuestionCreated(questionId, conditionId, threshold, targetBlockHeight, settlementBlock, msg.sender);
    }

    /// @notice Create a DifficultyRange question
    /// @param questionId Unique question identifier
    /// @param conditionId Associated CTF condition ID
    /// @param targetBlockHeight Block height to measure difficulty at
    /// @param buckets Difficulty range boundaries (must be sorted ascending)
    function createDifficultyRangeQuestion(bytes32 questionId, bytes32 conditionId, uint256 targetBlockHeight, uint256[] memory buckets) internal {
        LibDoefinStorage.AppStorage storage ds = LibDoefinStorage.appStorage();

        // Apply settlement delay
        uint256 settlementBlock = targetBlockHeight + LibDoefinStorage.SETTLEMENT_DELAY;

        _enforceSettlementCapacity(ds, settlementBlock);
        _recordQuestion(
            conditionId,
            LibDoefinStorage.QuestionType.DifficultyRange,
            _difficultyDecidingBlock(targetBlockHeight),
            settlementBlock
        );

        // Register question
        ds.oracleAdapterStorage.blockToRangeQuestions[settlementBlock].push(
            LibDoefinStorage.DifficultyRangeQuestion({
                questionId: questionId,
                conditionId: conditionId,
                targetBlockHeight: targetBlockHeight,
                buckets: buckets
            })
        );

        // Update stats
        ds.oracleAdapterStorage.totalQuestionsCreated++;

        // Emit generic event
        emit Events.QuestionCreated(questionId, conditionId, LibDoefinStorage.QuestionType.DifficultyRange, settlementBlock, msg.sender);

        // Emit specialized event with all question parameters
        emit Events.DifficultyRangeQuestionCreated(questionId, conditionId, targetBlockHeight, buckets, settlementBlock, msg.sender);
    }

    /// @notice Create a BlockCount question
    /// @param questionId Unique question identifier
    /// @param conditionId Associated CTF condition ID
    /// @param startTimestamp Start of time window
    /// @param endTimestamp End of time window
    /// @param countBuckets Block count range boundaries (must be sorted ascending)
    function createBlockCountQuestion(
        bytes32 questionId,
        bytes32 conditionId,
        uint256 startTimestamp,
        uint256 endTimestamp,
        uint256[] memory countBuckets
    ) internal {
        LibDoefinStorage.AppStorage storage ds = LibDoefinStorage.appStorage();

        // For timestamp-based questions, register at timestamp bucket (no settlement delay)
        uint256 bucket = getTimestampBucket(endTimestamp);

        // Register question
        ds.oracleAdapterStorage.timestampToBlockCountQuestions[bucket].push(
            LibDoefinStorage.BlockCountQuestion({
                questionId: questionId,
                conditionId: conditionId,
                startTimestamp: startTimestamp,
                endTimestamp: endTimestamp,
                countBuckets: countBuckets
            })
        );

        // Update stats
        ds.oracleAdapterStorage.totalQuestionsCreated++;

        // Emit generic event
        emit Events.QuestionCreated(questionId, conditionId, LibDoefinStorage.QuestionType.BlockCount, bucket, msg.sender);

        // Emit specialized event with all question parameters
        emit Events.BlockCountQuestionCreated(questionId, conditionId, startTimestamp, endTimestamp, countBuckets, bucket, msg.sender);
    }

    /// @notice Create a MiningDuration question
    /// @dev No production caller since DOE-23 disabled MiningDuration creation; the questions
    ///      created before still resolve through _resolveMiningDurationQuestion.
    /// @param questionId Unique question identifier
    /// @param conditionId Associated CTF condition ID
    /// @param startBlockHeight Starting block height
    /// @param blockCount Number of blocks to measure duration for
    /// @param durationBuckets Duration range boundaries in seconds (must be sorted ascending)
    function createMiningDurationQuestion(
        bytes32 questionId,
        bytes32 conditionId,
        uint256 startBlockHeight,
        uint256 blockCount,
        uint256[] memory durationBuckets
    ) internal {
        LibDoefinStorage.AppStorage storage ds = LibDoefinStorage.appStorage();

        // Apply settlement delay to the end block
        uint256 endBlockHeight = startBlockHeight + blockCount;
        uint256 settlementBlock = endBlockHeight + LibDoefinStorage.SETTLEMENT_DELAY;

        _enforceSettlementCapacity(ds, settlementBlock);
        _recordQuestion(conditionId, LibDoefinStorage.QuestionType.MiningDuration, endBlockHeight, settlementBlock);

        // Register question
        ds.oracleAdapterStorage.blockToDurationQuestions[settlementBlock].push(
            LibDoefinStorage.MiningDurationQuestion({
                questionId: questionId,
                conditionId: conditionId,
                startBlockHeight: startBlockHeight,
                blockCount: blockCount,
                durationBuckets: durationBuckets
            })
        );

        // Update stats
        ds.oracleAdapterStorage.totalQuestionsCreated++;

        // Emit generic event
        emit Events.QuestionCreated(questionId, conditionId, LibDoefinStorage.QuestionType.MiningDuration, settlementBlock, msg.sender);

        // Emit specialized event with all question parameters
        emit Events.MiningDurationQuestionCreated(
            questionId,
            conditionId,
            startBlockHeight,
            blockCount,
            durationBuckets,
            settlementBlock,
            msg.sender
        );
    }

    // ========================================
    // QUESTION REMOVAL
    // ========================================

    /**
     * @notice Take the question of a condition the owner has just voided out of its settlement queue
     * @dev DOE-09: a voided question stayed queued until its settlement block and held one of the
     *      MAX_QUESTIONS_PER_SETTLEMENT_BLOCK places there. It counts as resolved, exactly as when
     *      settlement skips it, so created == resolved + pending still holds (INV-ORC-4).
     * @dev The queue is found through the condition's question record. A condition without one (no
     *      oracle question, or created before the record existed) is left alone: its question, if
     *      any, is skipped at settlement as before.
     * @param conditionId The voided condition
     */
    function removeVoidedQuestion(bytes32 conditionId) internal {
        LibQuestionStorage.QuestionRecord memory record = LibQuestionStorage.questionStorage().records[conditionId];
        if (record.settlementBlock == 0) return;

        LibDoefinStorage.OracleAdapterStorage storage oas = LibDoefinStorage.appStorage().oracleAdapterStorage;
        if (record.questionType == LibDoefinStorage.QuestionType.DifficultyThreshold) {
            LibDoefinStorage.DifficultyThresholdQuestion[] storage queue = oas.blockToThresholdQuestions[record.settlementBlock];
            for (uint256 i = 0; i < queue.length; ++i) {
                if (queue[i].conditionId != conditionId) continue;
                if (i != queue.length - 1) queue[i] = queue[queue.length - 1];
                queue.pop();
                oas.totalQuestionsResolved++;
                return;
            }
        } else if (record.questionType == LibDoefinStorage.QuestionType.DifficultyRange) {
            LibDoefinStorage.DifficultyRangeQuestion[] storage queue = oas.blockToRangeQuestions[record.settlementBlock];
            for (uint256 i = 0; i < queue.length; ++i) {
                if (queue[i].conditionId != conditionId) continue;
                if (i != queue.length - 1) queue[i] = queue[queue.length - 1];
                queue.pop();
                oas.totalQuestionsResolved++;
                return;
            }
        } else {
            LibDoefinStorage.MiningDurationQuestion[] storage queue = oas.blockToDurationQuestions[record.settlementBlock];
            for (uint256 i = 0; i < queue.length; ++i) {
                if (queue[i].conditionId != conditionId) continue;
                if (i != queue.length - 1) queue[i] = queue[queue.length - 1];
                queue.pop();
                oas.totalQuestionsResolved++;
                return;
            }
        }
    }

    // ========================================
    // MAIN ENTRY POINT
    // ========================================

    /// @notice Main settlement function called after each block submission
    /// @dev Checks for conditions ready at current block and timestamp, then resolves them
    function settleCondition() internal {
        LibDoefinStorage.AppStorage storage ds = LibDoefinStorage.appStorage();

        uint256 currentHeight = ds.blockHeaderOracleStorage.currentBlockHeight;
        LibDoefinStorage.BlockHeader memory latestBlock = _getLatestBlockHeader();
        uint256 currentTimestamp = latestBlock.timestamp;

        // Update auxiliary mappings for timestamp queries
        _updateAuxiliaryMappings(currentHeight, currentTimestamp);

        // Resolve block-number based conditions
        _resolveConditionsAtBlock(currentHeight);

        // Resolve timestamp-based conditions
        _resolveConditionsAtTimestamp(currentTimestamp);
    }

    // ========================================
    // RESOLUTION COORDINATORS
    // ========================================

    /// @notice Resolve all conditions ready at a specific block height
    /// @param blockHeight The block height to check for ready conditions
    function _resolveConditionsAtBlock(uint256 blockHeight) private {
        LibDoefinStorage.AppStorage storage ds = LibDoefinStorage.appStorage();

        // Resolve DifficultyThreshold questions
        LibDoefinStorage.DifficultyThresholdQuestion[] storage thresholdQuestions = ds.oracleAdapterStorage.blockToThresholdQuestions[blockHeight];

        for (uint256 i = thresholdQuestions.length; i > 0; i--) {
            _resolveDifficultyThresholdQuestion(thresholdQuestions[i - 1]);
            thresholdQuestions.pop(); // Remove after resolution for gas refund
        }

        // Resolve DifficultyRange questions
        LibDoefinStorage.DifficultyRangeQuestion[] storage rangeQuestions = ds.oracleAdapterStorage.blockToRangeQuestions[blockHeight];

        for (uint256 i = rangeQuestions.length; i > 0; i--) {
            _resolveDifficultyRangeQuestion(rangeQuestions[i - 1]);
            rangeQuestions.pop();
        }

        // Resolve MiningDuration questions
        LibDoefinStorage.MiningDurationQuestion[] storage durationQuestions = ds.oracleAdapterStorage.blockToDurationQuestions[blockHeight];

        for (uint256 i = durationQuestions.length; i > 0; i--) {
            _resolveMiningDurationQuestion(durationQuestions[i - 1]);
            durationQuestions.pop();
        }
    }

    /// @notice Resolve all conditions ready at a specific timestamp
    /// @param timestamp The current block timestamp
    function _resolveConditionsAtTimestamp(uint256 timestamp) private {
        LibDoefinStorage.AppStorage storage ds = LibDoefinStorage.appStorage();

        // Get timestamp bucket
        uint256 bucket = getTimestampBucket(timestamp);

        // Resolve BlockCount questions
        LibDoefinStorage.BlockCountQuestion[] storage blockCountQuestions = ds.oracleAdapterStorage.timestampToBlockCountQuestions[bucket];

        for (uint256 i = blockCountQuestions.length; i > 0; i--) {
            LibDoefinStorage.BlockCountQuestion storage question = blockCountQuestions[i - 1];

            // Check if this question's endTimestamp has been reached
            if (timestamp >= question.endTimestamp) {
                _resolveBlockCountQuestion(question);
                // ORC-005: remove the question just resolved, not the array's last element.
                // Iterating downwards, the moved last element has already been examined.
                uint256 last = blockCountQuestions.length - 1;
                if (i - 1 != last) blockCountQuestions[i - 1] = blockCountQuestions[last];
                blockCountQuestions.pop();
            }
        }
    }

    // ========================================
    // TYPE-SPECIFIC RESOLUTION DISPATCHERS
    // ========================================

    /// @notice Resolve a DifficultyThreshold question
    /// @param question The question to resolve
    function _resolveDifficultyThresholdQuestion(LibDoefinStorage.DifficultyThresholdQuestion storage question) private {
        if (_skipIfResolved(question.conditionId)) return; // CTF-005: e.g. voided by the owner

        // Determine outcome: [0] = No (≤ threshold), [1] = Yes (> threshold), on the exact difficulty (DOE-03)
        uint256[] memory payouts = new uint256[](2);
        if (BlockHeaderUtils.exceedsDifficulty(_getBlockHeaderByNumber(question.targetBlockHeight), question.threshold)) {
            payouts[0] = 0;
            payouts[1] = 1;
        } else {
            payouts[0] = 1;
            payouts[1] = 0;
        }

        // Report to CTF
        LibCTFCondition._reportPayouts(address(this), question.questionId, payouts);

        // Update stats
        LibDoefinStorage.appStorage().oracleAdapterStorage.totalQuestionsResolved++;
    }

    /// @notice Resolve a DifficultyRange question
    /// @param question The question to resolve
    function _resolveDifficultyRangeQuestion(LibDoefinStorage.DifficultyRangeQuestion storage question) private {
        if (_skipIfResolved(question.conditionId)) return; // CTF-005: e.g. voided by the owner
        // Get actual difficulty at target block
        uint256 actualDifficulty = _getBlockDifficulty(question.targetBlockHeight);

        // Find which bucket the difficulty falls into
        uint256 outcomeSlotCount = question.buckets.length + 1;
        uint256 winningIndex = _findBucketIndex(actualDifficulty, question.buckets);

        // Create payout vector
        uint256[] memory payouts = new uint256[](outcomeSlotCount);
        payouts[winningIndex] = 1;

        // Report to CTF
        LibCTFCondition._reportPayouts(address(this), question.questionId, payouts);

        // Update stats
        LibDoefinStorage.appStorage().oracleAdapterStorage.totalQuestionsResolved++;
    }

    /// @notice Resolve a BlockCount question
    /// @param question The question to resolve
    function _resolveBlockCountQuestion(LibDoefinStorage.BlockCountQuestion storage question) private {
        if (_skipIfResolved(question.conditionId)) return; // CTF-005: e.g. voided by the owner
        LibDoefinStorage.AppStorage storage ds = LibDoefinStorage.appStorage();

        // Get block heights at start and end timestamps
        uint256 startBlockHeight = ds.oracleAdapterStorage.timestampToBlockHeight[question.startTimestamp];
        uint256 endBlockHeight = ds.oracleAdapterStorage.timestampToBlockHeight[question.endTimestamp];

        // If exact timestamps not found, find nearest blocks
        if (startBlockHeight == 0) {
            startBlockHeight = _findBlockByTimestamp(question.startTimestamp);
        }
        if (endBlockHeight == 0) {
            endBlockHeight = _findBlockByTimestamp(question.endTimestamp);
        }

        // Calculate actual block count
        uint256 actualBlockCount = endBlockHeight - startBlockHeight;

        // Find which bucket the count falls into
        uint256 outcomeSlotCount = question.countBuckets.length + 1;
        uint256 winningIndex = _findBucketIndex(actualBlockCount, question.countBuckets);

        // Create payout vector
        uint256[] memory payouts = new uint256[](outcomeSlotCount);
        payouts[winningIndex] = 1;

        // Report to CTF
        LibCTFCondition._reportPayouts(address(this), question.questionId, payouts);

        // Update stats
        ds.oracleAdapterStorage.totalQuestionsResolved++;
    }

    /// @notice Resolve a MiningDuration question
    /// @param question The question to resolve
    /// @dev ORC-003: the start and end timestamps come from `blockHeightToTimestamp` — recorded for
    ///      every applied header and rewritten on a reorg replay — not from the 17-slot ring. At
    ///      settlement (end + SETTLEMENT_DELAY) the start block is `blockCount + 6` deep, outside the
    ///      ring for any blockCount >= 11, and that read reverted inside header submission, freezing
    ///      the oracle. Bitcoin timestamps are not monotonic (only above the median of the previous
    ///      11), so an end timestamp below the start's is a zero duration, not an underflow.
    function _resolveMiningDurationQuestion(LibDoefinStorage.MiningDurationQuestion storage question) private {
        if (_skipIfResolved(question.conditionId)) return; // CTF-005: e.g. voided by the owner
        LibDoefinStorage.AppStorage storage ds = LibDoefinStorage.appStorage();
        uint256 startTime = ds.oracleAdapterStorage.blockHeightToTimestamp[question.startBlockHeight];
        uint256 endTime = ds.oracleAdapterStorage.blockHeightToTimestamp[question.startBlockHeight + question.blockCount];

        // Calculate actual mining duration
        uint256 actualDuration = endTime > startTime ? endTime - startTime : 0;

        // Find which bucket the duration falls into
        uint256 outcomeSlotCount = question.durationBuckets.length + 1;
        uint256 winningIndex = _findBucketIndex(actualDuration, question.durationBuckets);

        // Create payout vector
        uint256[] memory payouts = new uint256[](outcomeSlotCount);
        payouts[winningIndex] = 1;

        // Report to CTF
        LibCTFCondition._reportPayouts(address(this), question.questionId, payouts);

        // Update stats
        LibDoefinStorage.appStorage().oracleAdapterStorage.totalQuestionsResolved++;
    }

    // ========================================
    // HELPER FUNCTIONS
    // ========================================

    /// @dev CTF-005 — a condition can be resolved outside the adapter (voidCondition). Resolving it
    ///      again would revert ConditionAlreadyResolved inside header submission and freeze the
    ///      oracle, so its question is skipped instead. The caller still removes the question from
    ///      its queue, so a skipped question is counted as resolved: INV-ORC-4
    ///      (totalQuestionsResolved + pending == totalQuestionsCreated) keeps holding, and with it
    ///      the cut rehearsal's pending-question accounting.
    /// @return skipped True when the condition is already resolved (and the question was counted).
    function _skipIfResolved(bytes32 conditionId) private returns (bool skipped) {
        LibDoefinStorage.AppStorage storage ds = LibDoefinStorage.appStorage();
        skipped = ds.conditionalTokens.payoutDenominator[conditionId] != 0;
        if (skipped) ds.oracleAdapterStorage.totalQuestionsResolved++;
    }

    /// @notice Calculate timestamp bucket for efficient lookup
    /// @param timestamp The timestamp to bucket
    /// @return The bucketed timestamp
    /// @dev The `(t / BUCKET) * BUCKET` shape is an intentional bucket-floor — division
    ///      truncates to the floor, multiplication recovers the bucket boundary. Slither's
    ///      `divide-before-multiply` heuristic flags any expression of this shape because
    ///      it can lose precision; here the precision loss IS the operation (flooring).
    // slither-disable-next-line divide-before-multiply
    function getTimestampBucket(uint256 timestamp) internal pure returns (uint256) {
        return (timestamp / LibDoefinStorage.TIMESTAMP_BUCKET) * LibDoefinStorage.TIMESTAMP_BUCKET;
    }

    /// @notice Find which bucket index a value falls into
    /// @param value The value to categorize
    /// @param buckets The sorted bucket boundaries
    /// @return The index of the bucket (0 to buckets.length)
    function _findBucketIndex(uint256 value, uint256[] storage buckets) private view returns (uint256) {
        if (buckets.length == 0) {
            revert Errors.OracleAdapter_InvalidBucketConfiguration();
        }

        // Check if below first bucket
        if (value < buckets[0]) {
            return 0;
        }

        // Check if above or equal to last bucket
        if (value >= buckets[buckets.length - 1]) {
            return buckets.length;
        }

        // Find the bucket range (linear search for small arrays)
        for (uint256 i = 0; i < buckets.length - 1; i++) {
            if (value >= buckets[i] && value < buckets[i + 1]) {
                return i + 1;
            }
        }

        revert Errors.OracleAdapter_InvalidBucketConfiguration();
    }

    /// @notice Update auxiliary mappings for timestamp/block conversions
    /// @param blockHeight The block height
    /// @param timestamp The block timestamp
    function _updateAuxiliaryMappings(uint256 blockHeight, uint256 timestamp) private {
        LibDoefinStorage.AppStorage storage ds = LibDoefinStorage.appStorage();
        ds.oracleAdapterStorage.timestampToBlockHeight[timestamp] = blockHeight;
        ds.oracleAdapterStorage.blockHeightToTimestamp[blockHeight] = timestamp;
    }

    /// @notice Find block height closest to a given timestamp
    /// @param targetTimestamp The target timestamp
    /// @return blockHeight The closest block height
    function _findBlockByTimestamp(uint256 targetTimestamp) private view returns (uint256 blockHeight) {
        LibDoefinStorage.AppStorage storage ds = LibDoefinStorage.appStorage();

        // Try exact match first
        blockHeight = ds.oracleAdapterStorage.timestampToBlockHeight[targetTimestamp];
        if (blockHeight != 0) {
            return blockHeight;
        }

        // Search within ±10 blocks (approximately ±100 minutes)
        for (uint256 i = 1; i <= 10; i++) {
            // Try forward
            blockHeight = ds.oracleAdapterStorage.timestampToBlockHeight[targetTimestamp + (i * 60)];
            if (blockHeight != 0) {
                return blockHeight;
            }

            // Try backward
            if (targetTimestamp >= i * 60) {
                blockHeight = ds.oracleAdapterStorage.timestampToBlockHeight[targetTimestamp - (i * 60)];
                if (blockHeight != 0) {
                    return blockHeight;
                }
            }
        }

        revert Errors.OracleAdapter_BlockNotFoundForTimestamp();
    }

    /// @notice Get difficulty of a block at specific height, rounded down to an integer
    /// @dev Enough for range markets: the exact value is in [b, c) for integer bounds exactly when
    ///      its integer part is. Thresholds compare with `BlockHeaderUtils.exceedsDifficulty`.
    /// @param blockHeight The block height
    /// @return The difficulty value
    function _getBlockDifficulty(uint256 blockHeight) private view returns (uint256) {
        LibDoefinStorage.BlockHeader memory blockHeader = _getBlockHeaderByNumber(blockHeight);
        return BlockHeaderUtils.calculateDifficulty(blockHeader);
    }

    /// @notice Get block header by block number
    /// @param blockNumber The block number
    /// @return The block header
    function _getBlockHeaderByNumber(uint256 blockNumber) private view returns (LibDoefinStorage.BlockHeader memory) {
        LibDoefinStorage.AppStorage storage ds = LibDoefinStorage.appStorage();
        uint256 currentHeight = ds.blockHeaderOracleStorage.currentBlockHeight;

        // Verify block is within buffer range
        if (blockNumber > currentHeight || blockNumber <= currentHeight - LibDoefinStorage.NUM_OF_BLOCK_HEADERS) {
            revert Errors.OracleAdapter_BlockNotInBuffer();
        }

        // Calculate ring buffer index
        uint256 offset = currentHeight - blockNumber;
        uint256 index = (ds.blockHeaderOracleStorage.nextBlockIndex + LibDoefinStorage.NUM_OF_BLOCK_HEADERS - offset - 1) %
            LibDoefinStorage.NUM_OF_BLOCK_HEADERS;

        return ds.blockHeaderOracleStorage.blockHeaders[index];
    }

    /// @notice Get the latest block header
    /// @return The latest block header
    function _getLatestBlockHeader() private view returns (LibDoefinStorage.BlockHeader memory) {
        LibDoefinStorage.AppStorage storage ds = LibDoefinStorage.appStorage();
        uint256 currentBlockIndex = ((ds.blockHeaderOracleStorage.nextBlockIndex + LibDoefinStorage.NUM_OF_BLOCK_HEADERS) - 1) %
            LibDoefinStorage.NUM_OF_BLOCK_HEADERS;
        return ds.blockHeaderOracleStorage.blockHeaders[currentBlockIndex];
    }
}
