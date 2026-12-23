// SPDX-License-Identifier: AGPL-3.0
// Based on Diamond Standard by Nick Mudge: https://github.com/mudgen/diamond-3-hardhat
// Uses shared logic from Gnosis Conditional Tokens Framework: https://github.com/gnosis/conditional-tokens-contracts

pragma solidity ^0.8.20;

import {LibDoefinStorage} from "./LibDoefinStorage.sol";
import {Errors} from "./Errors.sol";
import {BlockHeaderUtils} from "./BlockHeaderUtils.sol";

/// @title LibConditionMetadata
/// @notice Library for encoding, decoding, and validating condition metadata
library LibConditionMetadata {
    
    // ========================================
    // QUESTION ID GENERATION
    // ========================================
    
    /// @notice Generate deterministic questionId for any question type
    /// @param questionType The type of question
    /// @param metadata Encoded question parameters
    /// @param salt Optional salt for duplicate questions
    /// @return questionId Deterministic question identifier
    function generateQuestionId(
        LibDoefinStorage.QuestionType questionType,
        bytes memory metadata,
        bytes32 salt
    ) internal pure returns (bytes32) {
        return keccak256(abi.encode(questionType, keccak256(metadata), salt));
    }
    
    // ========================================
    // DECODING FUNCTIONS
    // ========================================
    //
    // @dev Question metadata is encoded OFF-CHAIN (the JS helpers in
    //      `test/utils/oracleAdapterUtils.js` and the admin scripts under
    //      `scripts/admin-scripts/`); `ConditionManagerFacet.createConditionWithMetadata`
    //      accepts the already-encoded `bytes` blob. The on-chain symmetric
    //      `encode*` helpers were removed in the SCRUM-234 dead-code pass —
    //      they were never invoked by any production caller and the
    //      reachability analysis confirmed zero callsites in `contracts/`.
    //      Each `decode*` below mirrors the layout the JS side produces.


    /// @notice Decode DifficultyThreshold metadata
    function decodeDifficultyThreshold(bytes memory metadata)
        internal pure
        returns (uint256 threshold, uint256 targetBlockHeight)
    {
        return abi.decode(metadata, (uint256, uint256));
    }
    
    /// @notice Decode DifficultyRange metadata
    function decodeDifficultyRange(bytes memory metadata)
        internal pure
        returns (uint256 targetBlockHeight, uint256[] memory buckets)
    {
        return abi.decode(metadata, (uint256, uint256[]));
    }
    
    /// @notice Decode BlockCount metadata
    function decodeBlockCount(bytes memory metadata)
        internal pure
        returns (
            uint256 startTimestamp,
            uint256 endTimestamp,
            uint256[] memory countBuckets
        )
    {
        return abi.decode(metadata, (uint256, uint256, uint256[]));
    }
    
    /// @notice Decode MiningDuration metadata
    function decodeMiningDuration(bytes memory metadata)
        internal pure
        returns (
            uint256 startBlockHeight,
            uint256 blockCount,
            uint256[] memory durationBuckets
        )
    {
        return abi.decode(metadata, (uint256, uint256, uint256[]));
    }
    
    // ========================================
    // VALIDATION FUNCTIONS
    // ========================================
    
    /**
     * @notice How many blocks Bitcoin may be ahead of the oracle when a difficulty market is
     *         created (DOE-27): the deciding block must be further than this past the oracle's tip.
     * @dev The staleness limit (ConditionManagerFacet) bounds how old the oracle's newest header
     *      may be, not how many blocks Bitcoin has mined since. Blocks come at random, one per
     *      10 minutes on average, so in the hour the limit allows (1 hour is the setting this was
     *      sized for) Bitcoin mines about 6. The chance it mines 37 or more, enough to reach the
     *      deciding block, is about 1e-17 (Poisson, mean 6), and about 6e-5 if that header's
     *      timestamp is also 2 hours ahead, the most Bitcoin allows (mean 18).
     *      36 blocks is about 6 hours: markets can be created until about 6 hours before the block
     *      that decides them.
     */
    uint256 internal constant CREATION_LAG_MARGIN_BLOCKS = 36;

    /**
     * @notice Require that the difficulty at `targetBlockHeight` is not yet determined.
     * @dev ORC-006: Bitcoin difficulty is constant across each 2016-block period and is fixed once
     *      the last block of the previous period (⌊T/2016⌋·2016 − 1) is mined. Checking only
     *      `T > tip` let a market be created whose answer was already public.
     * @dev DOE-27: `currentBlockHeight` is the ORACLE's height, and Bitcoin can be a few blocks
     *      ahead of it while its newest header is still within the staleness limit. So the deciding
     *      block must be more than `lagMarginBlocks` past the oracle's tip:
     *      ⌊(tip + 1 + margin) / 2016⌋ < ⌊T / 2016⌋. Market creation passes
     *      CREATION_LAG_MARGIN_BLOCKS; only the test-only legacy creator passes 0.
     * @custom:reverts OracleAdapter_DifficultyAlreadyDecided if the target's period has begun, or
     *      its deciding block is within `lagMarginBlocks` of the oracle's tip
     */
    function enforceDifficultyUndecided(uint256 targetBlockHeight, uint256 currentBlockHeight, uint256 lagMarginBlocks) internal pure {
        uint256 interval = BlockHeaderUtils.DIFFICULTY_ADJUSTMENT_INTERVAL;
        if ((currentBlockHeight + 1 + lagMarginBlocks) / interval >= targetBlockHeight / interval) {
            revert Errors.OracleAdapter_DifficultyAlreadyDecided();
        }
    }

    /// @notice Validate DifficultyThreshold parameters
    function validateDifficultyThreshold(
        uint256 threshold,
        uint256 targetBlockHeight,
        uint256 outcomeSlotCount,
        uint256 currentBlockHeight,
        uint256 lagMarginBlocks
    ) internal pure {
        if (outcomeSlotCount != 2) {
            revert Errors.InvalidOutcomeSlotCount();
        }
        if (threshold == 0) {
            revert Errors.ZeroAmount();
        }
        if (targetBlockHeight <= currentBlockHeight) {
            revert Errors.ValueOutOfRange();
        }
        enforceDifficultyUndecided(targetBlockHeight, currentBlockHeight, lagMarginBlocks);
    }
    
    /// @notice Validate DifficultyRange parameters
    function validateDifficultyRange(
        uint256 targetBlockHeight,
        uint256[] memory buckets,
        uint256 outcomeSlotCount,
        uint256 currentBlockHeight,
        uint256 lagMarginBlocks
    ) internal pure {
        if (outcomeSlotCount != buckets.length + 1) {
            revert Errors.InvalidOutcomeSlotCount();
        }
        if (buckets.length == 0 || buckets.length > LibDoefinStorage.MAX_BUCKETS) {
            revert Errors.ValueOutOfRange();
        }
        if (targetBlockHeight <= currentBlockHeight) {
            revert Errors.ValueOutOfRange();
        }
        enforceDifficultyUndecided(targetBlockHeight, currentBlockHeight, lagMarginBlocks);

        // Validate buckets are strictly monotonically increasing
        for (uint256 i = 0; i < buckets.length - 1; i++) {
            if (buckets[i] >= buckets[i + 1]) {
                revert Errors.ValueOutOfRange();
            }
            if (buckets[i] == 0) {
                revert Errors.ZeroAmount();
            }
        }
        if (buckets[buckets.length - 1] == 0) {
            revert Errors.ZeroAmount();
        }
    }
    
    /// @notice Validate BlockCount parameters
    function validateBlockCount(
        uint256 startTimestamp,
        uint256 endTimestamp,
        uint256[] memory countBuckets,
        uint256 outcomeSlotCount
    ) internal view {
        if (outcomeSlotCount != countBuckets.length + 1) {
            revert Errors.InvalidOutcomeSlotCount();
        }
        if (countBuckets.length == 0 || countBuckets.length > LibDoefinStorage.MAX_BUCKETS) {
            revert Errors.ValueOutOfRange();
        }
        if (endTimestamp <= startTimestamp) {
            revert Errors.ValueOutOfRange();
        }
        if (startTimestamp <= block.timestamp) {
            revert Errors.ValueOutOfRange();
        }
        
        // Validate buckets are strictly monotonically increasing
        for (uint256 i = 0; i < countBuckets.length - 1; i++) {
            if (countBuckets[i] >= countBuckets[i + 1]) {
                revert Errors.ValueOutOfRange();
            }
            if (countBuckets[i] == 0) {
                revert Errors.ZeroAmount();
            }
        }
        if (countBuckets[countBuckets.length - 1] == 0) {
            revert Errors.ZeroAmount();
        }
        
        // Validate reasonable block count
        if (countBuckets[countBuckets.length - 1] > LibDoefinStorage.MAX_BLOCK_COUNT) {
            revert Errors.ValueOutOfRange();
        }
    }
    
    /// @notice Validate MiningDuration parameters
    /// @dev No production caller since DOE-23 disabled MiningDuration creation. Kept, like the
    ///      BlockCount helpers, for the test-only LegacyStateWriterFacet, which recreates the
    ///      markets created before.
    function validateMiningDuration(
        uint256 startBlockHeight,
        uint256 blockCount,
        uint256[] memory durationBuckets,
        uint256 outcomeSlotCount,
        uint256 currentBlockHeight
    ) internal pure {
        if (outcomeSlotCount != durationBuckets.length + 1) {
            revert Errors.InvalidOutcomeSlotCount();
        }
        if (durationBuckets.length == 0 || durationBuckets.length > LibDoefinStorage.MAX_BUCKETS) {
            revert Errors.ValueOutOfRange();
        }
        if (startBlockHeight <= currentBlockHeight) {
            revert Errors.ValueOutOfRange();
        }
        if (blockCount == 0 || blockCount > LibDoefinStorage.MAX_BLOCK_COUNT) {
            revert Errors.ValueOutOfRange();
        }
        
        // Validate buckets are strictly monotonically increasing
        for (uint256 i = 0; i < durationBuckets.length - 1; i++) {
            if (durationBuckets[i] >= durationBuckets[i + 1]) {
                revert Errors.ValueOutOfRange();
            }
            if (durationBuckets[i] == 0) {
                revert Errors.ZeroAmount();
            }
        }
        if (durationBuckets[durationBuckets.length - 1] == 0) {
            revert Errors.ZeroAmount();
        }
        
        // Validate reasonable duration
        if (durationBuckets[durationBuckets.length - 1] > LibDoefinStorage.MAX_DURATION) {
            revert Errors.ValueOutOfRange();
        }
    }
}
