// Markets the current rules no longer create, but which a deployed Diamond can hold, created through
// the test-only LegacyStateWriterFacet exactly as ConditionManagerFacet.createConditionWithMetadata
// did before:
//   - MiningDuration markets (DOE-23 disabled the type: the end block's miner picks the timestamp
//     the market measures). Those created before still resolve, trade and void.
//   - Difficulty markets created close to their deciding block (DOE-27 added a 36-block lead over
//     the oracle's tip). Tests of the trading cutoff and of resolution use real Bitcoin headers,
//     whose data starts too close to a boundary for the margin.
//
// This file registers no tests.

const { ethers } = require("hardhat");

const LEGACY_CREATORS = [
  "createLegacyMiningDuration(bytes,uint8,string,bytes32)",
  "createLegacyDifficultyMarket(uint8,bytes,uint8,string,bytes32)",
];

/** Cut the legacy market creators into `diamondAddress` and return them at that address. */
async function addLegacyMarketCreators(diamondAddress, owner) {
  const facet = await (await ethers.getContractFactory("LegacyStateWriterFacet")).deploy();
  await facet.deployed();
  const cut = [{ facetAddress: facet.address, action: 0 /* Add */, functionSelectors: LEGACY_CREATORS.map((f) => facet.interface.getSighash(f)) }];
  const diamondCut = await ethers.getContractAt("IDiamondCut", diamondAddress);
  await (await diamondCut.connect(owner).diamondCut(cut, ethers.constants.AddressZero, "0x")).wait();
  return ethers.getContractAt("LegacyStateWriterFacet", diamondAddress);
}

/** Create a MiningDuration market as `signer` (a market maker); returns { conditionId, questionId, receipt }. */
async function createLegacyMiningDuration(writer, signer, metadata, outcomeSlotCount, uri, salt = ethers.constants.HashZero) {
  const w = writer.connect(signer);
  const [conditionId, questionId] = await w.callStatic.createLegacyMiningDuration(metadata, outcomeSlotCount, uri, salt);
  const receipt = await (await w.createLegacyMiningDuration(metadata, outcomeSlotCount, uri, salt)).wait();
  return { conditionId, questionId, receipt };
}

/** Create a difficulty market with no lead over the oracle's tip; returns { conditionId, questionId, receipt }. */
async function createLegacyDifficultyMarket(writer, signer, questionType, metadata, outcomeSlotCount, uri, salt = ethers.constants.HashZero) {
  const w = writer.connect(signer);
  const [conditionId, questionId] = await w.callStatic.createLegacyDifficultyMarket(questionType, metadata, outcomeSlotCount, uri, salt);
  const receipt = await (await w.createLegacyDifficultyMarket(questionType, metadata, outcomeSlotCount, uri, salt)).wait();
  return { conditionId, questionId, receipt };
}

module.exports = { addLegacyMarketCreators, createLegacyMiningDuration, createLegacyDifficultyMarket };
