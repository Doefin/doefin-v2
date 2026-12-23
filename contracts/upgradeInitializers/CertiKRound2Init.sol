// SPDX-License-Identifier: AGPL-3.0
pragma solidity ^0.8.20;

import {LibDiamond} from "../libraries/LibDiamond.sol";
import {IERC1155TokenReceiver} from "../interfaces/IERC1155TokenReceiver.sol";

/**
 * @title CertiKRound2Init
 * @author Doefin
 * @notice The `_init` of the SCRUM-492 CertiK round-2 cut, for a Diamond deployed before it. It makes
 *         the Diamond's ERC-165 answers match what DiamondInit registers on a new Diamond:
 *         - DOE-25: the cut removes the ERC-1155 receiver functions, so the Diamond stops
 *           claiming IERC1155TokenReceiver.
 * @dev diamondCut delegatecalls `init`, so it writes the Diamond's storage. It only sets flags to
 *      fixed values, so running it again changes nothing. Called directly, it writes this
 *      contract's own storage, which nothing reads.
 */
contract CertiKRound2Init {
    function init() external {
        LibDiamond.DiamondStorage storage ds = LibDiamond.diamondStorage();
        ds.supportedInterfaces[type(IERC1155TokenReceiver).interfaceId] = false;
    }
}
