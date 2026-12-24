// SPDX-License-Identifier: AGPL-3.0
pragma solidity ^0.8.20;

import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";

/**
 * @title CallbackWallet
 * @notice TEST-ONLY smart wallet. It accepts every EIP-1271 signature, and the first time it
 *         receives an ERC-1155 token after `setCallback` it makes the preset call: what any order
 *         recipient's callback can do in the middle of a settlement (DOE-26).
 * @dev No access control: never deploy outside tests.
 */
contract CallbackWallet is IERC1271 {
    address public callbackTarget;
    bytes public callbackData;
    /// When true, a reverting callback is ignored and the transfer is accepted.
    bool public swallowRevert;
    /// Whether the last callback's call succeeded.
    bool public callbackSucceeded;

    /// @notice Make any call as this wallet (approvals, market creation, payout reports).
    function execute(address to, bytes calldata data) external returns (bytes memory ret) {
        bool ok;
        (ok, ret) = to.call(data);
        if (!ok) _bubble(ret);
    }

    /// @notice Arm the callback: the next ERC-1155 receipt calls `to` with `data`, once.
    function setCallback(address to, bytes calldata data, bool swallow) external {
        callbackTarget = to;
        callbackData = data;
        swallowRevert = swallow;
        callbackSucceeded = false;
    }

    function isValidSignature(bytes32, bytes calldata) external pure override returns (bytes4) {
        return IERC1271.isValidSignature.selector;
    }

    function onERC1155Received(address, address, uint256, uint256, bytes calldata) external returns (bytes4) {
        _fire();
        return this.onERC1155Received.selector;
    }

    function onERC1155BatchReceived(address, address, uint256[] calldata, uint256[] calldata, bytes calldata) external returns (bytes4) {
        _fire();
        return this.onERC1155BatchReceived.selector;
    }

    function _fire() private {
        address to = callbackTarget;
        if (to == address(0)) return;
        callbackTarget = address(0);
        (bool ok, bytes memory ret) = to.call(callbackData);
        if (!ok && !swallowRevert) _bubble(ret);
        callbackSucceeded = ok;
    }

    function _bubble(bytes memory ret) private pure {
        assembly {
            revert(add(ret, 32), mload(ret))
        }
    }
}
