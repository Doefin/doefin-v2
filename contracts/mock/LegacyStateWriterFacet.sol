// SPDX-License-Identifier: AGPL-3.0
pragma solidity ^0.8.20;

import {LibPositionRegistry} from "../libraries/LibPositionRegistry.sol";
import {LibAdminConfigStorage} from "../libraries/LibAdminConfigStorage.sol";
import {LibDoefinStorage} from "../libraries/LibDoefinStorage.sol";
import {LibAccessControl} from "../libraries/LibAccessControl.sol";
import {LibCTFCondition} from "../libraries/LibCTFCondition.sol";
import {LibConditionMetadata} from "../libraries/LibConditionMetadata.sol";
import {LibOracleAdapter} from "../libraries/LibOracleAdapter.sol";
import {LibDoefinBlockHeaderOracle} from "../libraries/LibDoefinBlockHeaderOracle.sol";
import {Errors} from "../libraries/Errors.sol";
import {Events} from "../libraries/Events.sol";

/**
 * @title LegacyStateWriterFacet
 * @notice TEST-ONLY facet: reproduces state that a deployment from before the SCRUM-214 cut can
 *         hold but the fixed code can no longer create.
 *         - registerLegacyMarket (CTF-001): a market-registry entry written directly, as a pre-fix
 *           splitPosition did for any partition. Since the fix only a canonical root split
 *           registers, so this is the only way to drive SettlementFacet._conditionAndPartition's
 *           full-partition guard.
 *         - clearResolutionFeeSnapshot (CTF-007): a resolved condition without a resolution-fee
 *           snapshot, as every condition resolved before the cut is.
 *         - createLegacyMiningDuration (DOE-23): a MiningDuration market, created exactly as
 *           ConditionManagerFacet.createConditionWithMetadata did before the type was disabled.
 *           Markets created then still resolve, trade and void, so tests of those paths need one.
 *         - createLegacyDifficultyMarket (DOE-27): a difficulty market created without the lead
 *           over the oracle's tip, as before that margin existed.
 *         - cancelResolvedCondition (DOE-18): a condition cancelled after its resolver reported, as
 *           cancelCondition allowed before. voidCondition must still refuse it.
 * @dev Never cut into a production Diamond.
 */
contract LegacyStateWriterFacet {
    /// @notice Register `positionIds` / `partitions` as the market of (condition, parent, collateral).
    function registerLegacyMarket(
        uint256[] calldata positionIds,
        uint256[] calldata partitions,
        bytes32 conditionId,
        bytes32 parentCollectionId,
        address collateralToken
    ) external {
        LibPositionRegistry.registerPositionPairs(positionIds, partitions, conditionId, parentCollectionId, collateralToken);
    }

    /// @notice Drop `conditionId`'s resolution-fee snapshot, leaving it as a pre-cut resolution.
    function clearResolutionFeeSnapshot(bytes32 conditionId) external {
        delete LibAdminConfigStorage.adminConfigStorage().resolutionFeeAtResolution[conditionId];
    }

    /// @notice Mark a resolved condition cancelled, as cancelCondition did before DOE-18.
    function cancelResolvedCondition(bytes32 conditionId) external {
        LibDoefinStorage.ConditionalTokensStorage storage ct = LibDoefinStorage.appStorage().conditionalTokens;
        if (ct.payoutDenominator[conditionId] == 0) revert Errors.ConditionNotResolved();
        ct.conditions[conditionId].active = false;
    }

    /// @notice Create a MiningDuration market as createConditionWithMetadata did before DOE-23:
    ///         market makers only, the oracle-freshness check, the same validation and records.
    function createLegacyMiningDuration(
        bytes calldata metadata,
        uint8 outcomeSlotCount,
        string calldata metadataURI,
        bytes32 salt
    ) external returns (bytes32 conditionId, bytes32 questionId) {
        uint256 tip;
        (conditionId, questionId, tip) = _prepareLegacy(LibDoefinStorage.QuestionType.MiningDuration, metadata, outcomeSlotCount, metadataURI, salt);
        (uint256 startBlockHeight, uint256 blockCount, uint256[] memory durationBuckets) = LibConditionMetadata.decodeMiningDuration(metadata);
        LibConditionMetadata.validateMiningDuration(startBlockHeight, blockCount, durationBuckets, outcomeSlotCount, tip);
        LibOracleAdapter.createMiningDurationQuestion(questionId, conditionId, startBlockHeight, blockCount, durationBuckets);
        emit Events.ConditionCreated(conditionId, address(this), questionId, outcomeSlotCount, metadataURI, msg.sender);
    }

    /// @notice Create a difficulty market as createConditionWithMetadata did before DOE-27, with no
    ///         lead over the oracle's tip: the target's period need only start after the next block.
    ///         For tests of trading cutoffs and resolution on real headers, which start too close to
    ///         a boundary for the margin.
    function createLegacyDifficultyMarket(
        LibDoefinStorage.QuestionType questionType,
        bytes calldata metadata,
        uint8 outcomeSlotCount,
        string calldata metadataURI,
        bytes32 salt
    ) external returns (bytes32 conditionId, bytes32 questionId) {
        uint256 tip;
        (conditionId, questionId, tip) = _prepareLegacy(questionType, metadata, outcomeSlotCount, metadataURI, salt);
        if (questionType == LibDoefinStorage.QuestionType.DifficultyThreshold) {
            (uint256 threshold, uint256 targetBlockHeight) = LibConditionMetadata.decodeDifficultyThreshold(metadata);
            LibConditionMetadata.validateDifficultyThreshold(threshold, targetBlockHeight, outcomeSlotCount, tip, 0);
            LibOracleAdapter.createDifficultyThresholdQuestion(questionId, conditionId, threshold, targetBlockHeight);
        } else if (questionType == LibDoefinStorage.QuestionType.DifficultyRange) {
            (uint256 targetBlockHeight, uint256[] memory buckets) = LibConditionMetadata.decodeDifficultyRange(metadata);
            LibConditionMetadata.validateDifficultyRange(targetBlockHeight, buckets, outcomeSlotCount, tip, 0);
            LibOracleAdapter.createDifficultyRangeQuestion(questionId, conditionId, targetBlockHeight, buckets);
        } else {
            revert Errors.OracleAdapter_InvalidQuestionType();
        }
        emit Events.ConditionCreated(conditionId, address(this), questionId, outcomeSlotCount, metadataURI, msg.sender);
    }

    /// @dev The part of createConditionWithMetadata every type shares: role, freshness, ids, record.
    ///      The caller emits ConditionCreated last, as the facet does.
    function _prepareLegacy(
        LibDoefinStorage.QuestionType questionType,
        bytes calldata metadata,
        uint8 outcomeSlotCount,
        string calldata metadataURI,
        bytes32 salt
    ) private returns (bytes32 conditionId, bytes32 questionId, uint256 tip) {
        LibAccessControl.enforceIsMarketMaker();
        if (outcomeSlotCount <= 1) revert Errors.InvalidOutcomeSlotCount();

        uint256 maxStaleness = LibAdminConfigStorage.adminConfigStorage().maxOracleStaleness;
        if (maxStaleness != 0 && block.timestamp > LibDoefinBlockHeaderOracle.getLatestBlockHeader().timestamp + maxStaleness) {
            revert Errors.OracleAdapter_OracleStale();
        }
        tip = LibDoefinBlockHeaderOracle.getCurrentBlockHeight();

        questionId = LibConditionMetadata.generateQuestionId(questionType, metadata, salt);
        conditionId = LibCTFCondition.prepareCondition(address(this), questionId, outcomeSlotCount);
        LibDoefinStorage.appStorage().conditionalTokens.conditions[conditionId] = LibDoefinStorage.Condition({
            oracle: address(this),
            questionId: questionId,
            outcomeSlotCount: outcomeSlotCount,
            metadataURI: metadataURI,
            active: true,
            creator: msg.sender
        });
    }
}
