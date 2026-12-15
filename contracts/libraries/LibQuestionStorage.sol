// SPDX-License-Identifier: AGPL-3.0
pragma solidity ^0.8.20;

import {LibDoefinStorage} from "./LibDoefinStorage.sol";

/**
 * @title LibQuestionStorage
 * @author Doefin
 * @notice EIP-7201 namespaced storage for per-condition facts about its oracle question.
 * @dev SCRUM-492 (CertiK DOE-13 / DOE-09). The question queues in `LibDoefinStorage` are keyed by
 *      settlement block, so nothing could be looked up from a condition: settlement could not tell
 *      when a market's outcome becomes public, and voiding a condition could not find its question.
 */
library LibQuestionStorage {
    /// @dev EIP-7201 namespace slot. Derivation:
    ///      keccak256(abi.encode(uint256(keccak256("doefin.question.storage")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 internal constant STORAGE_POSITION =
        0x3a3056f80c4db3185627dff13072f28d98f972997e7955464eecfbe72f80be00;

    /// @notice What a condition's question was registered with. One storage slot.
    struct QuestionRecord {
        /// @notice Bitcoin height whose header makes the outcome public: no settlement from there on.
        uint64 tradingCutoffBlock;
        /// @notice Height at which the question resolves — the key of its queue.
        uint64 settlementBlock;
        /// @notice Type of the question — which queue holds it.
        LibDoefinStorage.QuestionType questionType;
    }

    /// @custom:storage-location erc7201:doefin.question.storage
    struct QuestionStorage {
        /// @notice Question record per condition. All zero for a condition without a block-keyed
        ///         oracle question, and for one created before this namespace existed.
        mapping(bytes32 => QuestionRecord) records;
    }

    /// @notice Returns the question storage struct at its EIP-7201 namespace slot.
    /// @return qs Storage pointer to QuestionStorage
    function questionStorage() internal pure returns (QuestionStorage storage qs) {
        bytes32 position = STORAGE_POSITION;
        assembly {
            qs.slot := position
        }
    }
}
