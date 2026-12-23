// SPDX-License-Identifier: AGPL-3.0
// Based on Diamond Standard by Nick Mudge: https://github.com/mudgen/diamond-3-hardhat
// Uses shared logic from Gnosis Conditional Tokens Framework: https://github.com/gnosis/conditional-tokens-contracts

pragma solidity ^0.8.20;

import {LibDoefinStorage} from "../libraries/LibDoefinStorage.sol";
import {LibAdminConfigStorage} from "../libraries/LibAdminConfigStorage.sol";
import {LibConstants} from "../libraries/LibConstants.sol";
import {LibCTHelpers} from "../libraries/LibCTHelpers.sol";
import {LibERC1155} from "../libraries/LibERC1155.sol";
import {IConditionalTokens} from "../interfaces/IConditionalTokens.sol";
import {LibCTFCondition} from "../libraries/LibCTFCondition.sol";
import {LibDiamond} from "../libraries/LibDiamond.sol";
import {LibReentrancyGuard} from "../libraries/LibReentrancyGuard.sol";
import {Errors} from "../libraries/Errors.sol";
import {Events} from "../libraries/Events.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/**
 * @title ConditionalTokensFacet
 * @author Doefin
 * @notice Diamond facet implementing Gnosis Conditional Token Framework (CTF) functionality
 * @dev Provides core CTF operations: condition preparation, position splitting/merging, and payout redemption
 * @dev Integrates with Doefin's fee system and supports both direct and parent position redemptions
 * @dev Based on Gnosis CTF contracts with custom fee handling and enhanced security features
 */
contract ConditionalTokensFacet is IConditionalTokens {
    using SafeERC20 for IERC20;

    /**
     * @notice Prepares a new condition for outcome prediction
     * @dev Creates a condition that can be used to split collateral into outcome positions
     * @dev Only contract owner can prepare conditions to maintain quality control
     * @dev Generates a unique condition ID based on oracle, question, and outcome count
     * @param oracle The address authorized to resolve this condition
     * @param questionId Unique identifier for the question being asked
     * @param outcomeSlotCount Number of possible outcomes (must be >= 2)
     * @custom:emits ConditionPreparation and ConditionCreated (empty metadata URI)
     * @custom:reverts NotContractOwner if caller is not contract owner
     * @custom:security Owner-only access prevents spam conditions
     * @custom:note Condition must be resolved by the specified oracle to enable redemptions
     * @custom:note DOE-04 — writes the same managed record as ConditionManagerFacet.createCondition,
     *      so orders on the condition settle and it can be cancelled and voided.
     */
    function prepareCondition(address oracle, bytes32 questionId, uint8 outcomeSlotCount) external override {
        LibDiamond.enforceIsContractOwner();
        bytes32 conditionId = LibCTFCondition.prepareCondition(oracle, questionId, outcomeSlotCount);

        LibDoefinStorage.appStorage().conditionalTokens.conditions[conditionId] = LibDoefinStorage.Condition({
            oracle: oracle,
            questionId: questionId,
            outcomeSlotCount: outcomeSlotCount,
            metadataURI: "",
            active: true,
            creator: msg.sender
        });

        emit Events.ConditionPreparation(conditionId, oracle, questionId, outcomeSlotCount);
        emit Events.ConditionCreated(conditionId, oracle, questionId, outcomeSlotCount, "", msg.sender);
    }

    /**
     * @notice Reports the payout vector for a resolved condition
     * @dev Only the designated oracle can report payouts to resolve the condition
     * @dev Payout values determine redemption ratios for each outcome position
     * @dev Array length must match the outcomeSlotCount from condition preparation
     * @param questionId The unique identifier for the question being resolved
     * @param payouts Array of payout numerators for each outcome (denominator is sum of all)
     * @custom:emits PayoutReported (via LibCTFCondition implementation)
     * @custom:reverts if msg.sender is not the oracle the condition was prepared for
     * @custom:reverts InvalidPayouts if payout array doesn't match expected format
     * @custom:security Oracle-only access ensures trusted resolution
     * @custom:security DOE-26 — takes the shared reentrancy lock, so an external resolver that
     *      receives a position during settlement (an ERC-1155 callback) cannot resolve the
     *      condition before that settlement finishes. Settlement also re-checks the condition
     *      after its transfers, which covers the paths that do not go through here.
     * @custom:reverts ReentrantCall inside another locked call
     * @custom:note Payouts are normalized: winning outcome = 1, losing outcomes = 0 for binary markets
     */
    function reportPayouts(bytes32 questionId, uint256[] calldata payouts) external override {
        LibReentrancyGuard._nonReentrantBefore();

        // Convert calldata to memory for library call
        uint256[] memory payoutsMemory = new uint256[](payouts.length);
        for (uint256 i = 0; i < payouts.length; i++) {
            payoutsMemory[i] = payouts[i];
        }

        // CTF-006: a cancelled managed condition is settled by the owner (voidCondition), not by
        // its resolver. A condition with no record (creator == 0: prepared before DOE-04) is unaffected.
        if (payouts.length > 0 && payouts.length <= type(uint8).max) {
            bytes32 conditionId = LibCTHelpers.getConditionId(msg.sender, questionId, uint8(payouts.length));
            LibDoefinStorage.Condition storage cond = LibDoefinStorage.appStorage().conditionalTokens.conditions[conditionId];
            if (cond.creator != address(0) && !cond.active) revert Errors.ConditionNotActive();
        }

        // Call library function with msg.sender as oracle
        LibCTFCondition._reportPayouts(msg.sender, questionId, payoutsMemory);

        LibReentrancyGuard._nonReentrantAfter();
    }

    /**
     * @notice Splits collateral tokens into conditional outcome positions
     * @dev Converts collateral tokens into ERC1155 position tokens representing possible outcomes
     * @dev User must have approved this contract to spend their collateral tokens
     * @dev Position tokens can be traded before condition resolution
     * @param collateralToken The ERC20 token being used as collateral
     * @param parentCollectionId The parent collection (typically 0x0 for root positions)
     * @param conditionId The condition identifier determining possible outcomes
     * @param partition Array specifying which outcomes to create positions for
     * @param amount Amount of collateral tokens to split into positions
     * @custom:emits PositionSplit with split details
     * @custom:reverts InsufficientBalance if user doesn't have enough collateral
     * @custom:reverts InsufficientAllowance if approval is insufficient
     * @custom:note Partition array determines which outcome positions are minted
     * @custom:gas Cost scales with number of outcomes in partition
     */
    function splitPosition(
        address collateralToken,
        bytes32 parentCollectionId,
        bytes32 conditionId,
        uint256[] calldata partition,
        uint256 amount
    ) external override {
        LibCTFCondition._splitPosition(msg.sender, collateralToken, parentCollectionId, conditionId, amount, partition);

        emit Events.PositionSplit(msg.sender, collateralToken, parentCollectionId, conditionId, partition, amount);
    }

    /**
     * @notice Merges conditional outcome positions back into collateral tokens
     * @dev Opposite of splitPosition - burns position tokens and returns collateral
     * @dev User must own sufficient position tokens for all outcomes in the partition
     * @dev Only possible with complete sets of positions covering all outcomes
     * @param collateralToken The ERC20 token that will be returned
     * @param parentCollectionId The parent collection (must match original split)
     * @param conditionId The condition identifier (must match original split)
     * @param partition Array specifying which position tokens to merge
     * @param amount Amount of position tokens to merge back to collateral
     * @custom:emits PositionsMerge with merge details
     * @custom:reverts InsufficientBalance if user doesn't own enough position tokens
     * @custom:reverts InvalidPartition if partition doesn't represent complete set
     * @custom:note Merge requires holding all outcome positions in equal amounts
     * @custom:gas Cheaper than individual sales when market outcome is uncertain
     */
    function mergePositions(
        address collateralToken,
        bytes32 parentCollectionId,
        bytes32 conditionId,
        uint256[] calldata partition,
        uint256 amount
    ) external override {
        LibCTFCondition._mergePositions(msg.sender, collateralToken, parentCollectionId, conditionId, partition, amount);

        emit Events.PositionsMerge(msg.sender, collateralToken, parentCollectionId, conditionId, partition, amount);
    }

    /**
     * @notice Redeems position tokens for collateral after condition resolution
     * @dev Burns winning position tokens and transfers collateral minus resolution fees
     * @dev Supports both direct collateral redemption and parent position minting
     * @dev Only works after condition has been resolved with reported payouts
     * @param collateralToken The ERC20 token to redeem (must match position)
     * @param parentCollectionId The parent collection (0x0 for direct redemption)
     * @param conditionId The resolved condition identifier
     * @param indexSets Array of outcome index sets representing positions to redeem
     * @custom:emits PayoutRedemption with redemption details
     * @custom:emits PayoutRedemptionFeePaid if resolution fee applied
     * @custom:emits PayoutRedeemedToParentPosition (net of the fee) for parent collection redemptions
     * @custom:emits PositionFeeAccrued if a resolution fee applied to a parent collection redemption
     * @custom:reverts ConditionNotResolved if condition hasn't been resolved
     * @custom:reverts ConditionNotPrepared if condition was never prepared
     * @custom:reverts InvalidIndexSet if index set is invalid
     * @custom:security Reentrancy protection on external token transfers
     * @custom:note Resolution fees are deducted from payout amount
     * @custom:gas Cost scales with number of position types being redeemed
     * @custom:note DOE-21 — each position's payout is rounded down, so a payout vector that does not
     *      divide the balance loses less than one raw unit (0.000001 of a 6-decimal token) per redeemed
     *      position. Rounding down is deliberate: rounding up could pay out more than the collateral
     *      held. The remainder stays in the Diamond. A winner-takes-all payout has no remainder.
     */
    function redeemPositions(
        address collateralToken,
        bytes32 parentCollectionId,
        bytes32 conditionId,
        uint256[] calldata indexSets
    ) external override {
        LibDoefinStorage.AppStorage storage ds = LibDoefinStorage.appStorage();
        uint256 den = ds.conditionalTokens.payoutDenominator[conditionId];
        if (den == 0) revert Errors.ConditionNotResolved();

        uint8 outcomeSlotCount = uint8(ds.conditionalTokens.payoutNumerators[conditionId].length);
        if (outcomeSlotCount == 0) revert Errors.ConditionNotPrepared();

        uint256 totalPayout = 0;

        uint256 fullIndexSet = (1 << outcomeSlotCount) - 1;

        for (uint256 i = 0; i < indexSets.length; i++) {
            uint256 indexSet = indexSets[i];
            if (indexSet == 0 || indexSet >= fullIndexSet) revert Errors.InvalidIndexSet();

            uint256 posId = _getPositionId(collateralToken, parentCollectionId, conditionId, indexSet);
            uint256 stake = LibERC1155.balanceOf(msg.sender, posId);
            if (stake == 0) {
                continue;
            }

            uint256 payoutNumerator = 0;
            uint256[] memory conditionPayoutNumerators = ds.conditionalTokens.payoutNumerators[conditionId];
            for (uint256 j = 0; j < outcomeSlotCount; j++) {
                if ((indexSet & (1 << j)) != 0) {
                    payoutNumerator += conditionPayoutNumerators[j];
                }
            }

            uint256 payout = (stake * payoutNumerator) / den;
            totalPayout += payout;
            LibERC1155._burn(msg.sender, posId, stake);
        }

        if (totalPayout > 0) {
            if (parentCollectionId == bytes32(0)) {
                _handlePayoutTransfer(collateralToken, msg.sender, totalPayout, LibCTFCondition.resolutionFeeBps(conditionId));
            } else {
                (uint256 parentPosId, uint256 net) =
                    LibCTFCondition._payToParentPosition(msg.sender, collateralToken, parentCollectionId, conditionId, totalPayout);
                emit Events.PayoutRedeemedToParentPosition(msg.sender, collateralToken, parentCollectionId, conditionId, parentPosId, net);
            }
        }

        emit Events.PayoutRedemption(msg.sender, collateralToken, parentCollectionId, conditionId, indexSets, totalPayout);
    }

    /**
     * @notice Converts the resolution fee booked in a position once that position's condition resolves.
     * @dev DOE-06 — it only moves value inside the fee bank, to the collateral balance swept by
     *      AdminConfigFacet.withdrawFees (root) or to the parent position (nested).
     * @dev Anyone may collect a root position. A nested one is owner-only, because collection ids are
     *      points that add up: for any resolved condition a caller can compute a parent that leads to
     *      the same position, and naming a losing outcome there would erase the claim. With no parent
     *      the condition and index set are fixed by the hash, so a root position has only one route.
     * @param collateralToken The collateral token behind the position
     * @param parentCollectionId The parent collection of the position (0x0 for a root position)
     * @param conditionId The resolved condition of the position
     * @param indexSet The outcome index set of the position
     * @return payout Units credited (0 if the position lost)
     * @custom:emits PositionFeeCollected; FeeAccrued (root) or PositionFeeAccrued (nested) if it paid
     * @custom:reverts NotContractOwner (nested), ConditionNotResolved, InvalidIndexSet, ZeroAmount
     */
    function collectPositionFees(
        address collateralToken,
        bytes32 parentCollectionId,
        bytes32 conditionId,
        uint256 indexSet
    ) external override returns (uint256 payout) {
        if (parentCollectionId != bytes32(0)) LibDiamond.enforceIsContractOwner();
        return LibCTFCondition._collectPositionFees(collateralToken, parentCollectionId, conditionId, indexSet);
    }

    /// @notice Resolution fees booked in `positionId`, in units of that position (DOE-06).
    function getAccruedPositionFees(uint256 positionId) external view override returns (uint256) {
        return LibAdminConfigStorage.adminConfigStorage().accruedPositionFees[positionId];
    }

    /**
     * @notice Handles payout transfers with resolution-fee accrual into the in-Diamond fee bank.
     * @dev SCRUM-236 — the pre-bank flow checked `feeReceiver != 0` *before* the zero-fee
     *      short-circuit, which bricked `redeemPositions` on a fresh-deploy default
     *      (`feeReceiver == address(0) && resolutionFeeBps == 0`) — the original
     *      CR-3291973203 finding. Under the pull-payment model the resolution fee no
     *      longer requires a `feeReceiver` at redemption time: it accrues to
     *      `acs.accruedFees[token]` and is swept later by `AdminConfigFacet.withdrawFees`.
     *      That eliminates the bypass-DoS class entirely: the `feeReceiver` check moves
     *      to `withdrawFees`. The fee-zero case is now a true no-op (no SSTORE, no event).
     * @dev Uses the existing reentrancy guard for the external user transfer. The
     *      accrual is a single SSTORE before the transfer (CEI ordering); no external
     *      call to `feeReceiver` happens on this path.
     * @param collateralToken The ERC20 token being transferred
     * @param recipient The address receiving the payout
     * @param amount The gross payout amount before fees
     * @param feeBps The condition's resolution fee rate, captured at resolution (CTF-007)
     * @custom:emits PayoutRedemptionFeePaid if a fee is accrued.
     * @custom:emits FeeAccrued (kind = FEE_KIND_RESOLUTION) if a fee is accrued.
     * @custom:security Protected against reentrancy on the user payout transfer.
     * @custom:audit CR-3291973203 — zero-fee + zero-feeReceiver no longer reverts.
     */
    function _handlePayoutTransfer(address collateralToken, address recipient, uint256 amount, uint16 feeBps) internal {
        LibAdminConfigStorage.AdminConfigStorage storage acs = LibAdminConfigStorage.adminConfigStorage();
        // CTF-007: `feeBps` is the rate captured when the condition resolved (see
        // LibCTFCondition.resolutionFeeBps), not the live rate.

        // SCRUM-236: fee-zero is a true symmetric no-op. No SSTORE on `accruedFees`,
        // no `FeeAccrued` emission — required for INV-FEE-NEW symmetry under fee == 0
        // AND for the CR-3291973203 regression check (a zero-fee redeem must not revert
        // and must not emit a spurious zero-amount event).
        if (feeBps == 0) {
            LibReentrancyGuard._nonReentrantBefore();
            IERC20(collateralToken).safeTransfer(recipient, amount);
            LibReentrancyGuard._nonReentrantAfter();
            return;
        }

        uint256 feeAmount = (amount * feeBps) / LibConstants.BPS_DENOMINATOR;
        uint256 userAmount = amount - feeAmount;

        // SCRUM-236: the resolution fee already sits in the Diamond's ERC20 balance
        // (the redeemed payout was internal); just book it into `accruedFees` and
        // pay the user their net. The `feeAmount > 0` guard prevents a spurious
        // FeeAccrued for the extreme rounding case where `amount * feeBps` truncates
        // to zero (e.g. a 1-wei payout with feeBps < BPS_DENOMINATOR).
        if (feeAmount > 0) {
            acs.accruedFees[collateralToken] += feeAmount;
            emit Events.FeeAccrued(collateralToken, feeAmount, LibConstants.FEE_KIND_RESOLUTION);
        }

        // Keep the existing PayoutRedemptionFeePaid event so off-chain redemption
        // analytics still see the per-redeem fee attribution. The address passed as
        // `feeReceiver` is the current `acs.feeReceiver` snapshot; if it is zero
        // the event simply carries the zero address (the funds are safely in the bank
        // and the owner can set a receiver before the next `withdrawFees`).
        LibReentrancyGuard._nonReentrantBefore();
        IERC20(collateralToken).safeTransfer(recipient, userAmount);
        LibReentrancyGuard._nonReentrantAfter();

        emit Events.PayoutRedemptionFeePaid(recipient, acs.feeReceiver, feeAmount, userAmount);
    }

    /**
     * @notice Calculates position ID for a given collateral token and collection
     * @dev Internal helper for position identification in conditional token system
     * @dev Position IDs are deterministic based on token, collection, and index set
     * @param collateralToken The ERC20 token backing the position
     * @param parentCollectionId The parent collection identifier
     * @param conditionId The condition this position belongs to
     * @param indexSet The outcome index set this position represents
     * @return The unique ERC1155 position token ID
     * @custom:note Position IDs are globally unique across all conditions and tokens
     * @custom:view Pure calculation with no storage access
     */
    function _getPositionId(
        address collateralToken,
        bytes32 parentCollectionId,
        bytes32 conditionId,
        uint256 indexSet
    ) internal view returns (uint256) {
        bytes32 collId = LibCTHelpers.getCollectionId(parentCollectionId, conditionId, indexSet);
        return LibCTHelpers.getPositionId(collateralToken, collId);
    }

    /**
     * @notice Calculates condition ID for given oracle, question, and outcome count
     * @dev Public helper function for deterministic condition ID generation
     * @dev Condition IDs are globally unique across all questions and oracles
     * @param oracle The address authorized to resolve the condition
     * @param questionId The unique question identifier
     * @param outcomeSlotCount The number of possible outcomes
     * @return The unique condition identifier
     * @custom:note Useful for off-chain applications to predict condition IDs
     * @custom:pure Deterministic calculation with no storage dependencies
     */
    function getConditionId(address oracle, bytes32 questionId, uint8 outcomeSlotCount) external pure returns (bytes32) {
        return LibCTHelpers.getConditionId(oracle, questionId, outcomeSlotCount);
    }

    function getCollectionId(bytes32 parentCollectionId, bytes32 conditionId, uint256 indexSet) external view returns (bytes32) {
        return LibCTHelpers.getCollectionId(parentCollectionId, conditionId, indexSet);
    }

    function getPositionId(address collateralToken, bytes32 collectionId) external pure returns (uint256) {
        return LibCTHelpers.getPositionId(collateralToken, collectionId);
    }

    /**
     * @notice Retrieves payout numerators for a resolved condition
     * @dev Returns the payout distribution reported by the oracle for condition resolution
     * @dev Payout denominators are calculated as the sum of all numerators
     * @param conditionId The condition identifier to query
     * @return Array of payout numerators for each outcome (empty if unresolved)
     * @custom:view Read-only access to resolution data
     * @custom:note For binary markets: winning outcome = [1,0] or [0,1], ties = [1,1]
     */
    function getPayoutNumerators(bytes32 conditionId) external view override returns (uint256[] memory) {
        return LibDoefinStorage.appStorage().conditionalTokens.payoutNumerators[conditionId];
    }
}
