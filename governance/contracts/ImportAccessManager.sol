// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

// SCRUM-492 (CertiK DOE-01, DOE-14): the Diamond's owner is OpenZeppelin's AccessManager, unmodified.
// This file only brings it into the governance build (hardhat.governance.config.js); it declares nothing.
import {AccessManager} from "@openzeppelin/contracts/access/manager/AccessManager.sol";
