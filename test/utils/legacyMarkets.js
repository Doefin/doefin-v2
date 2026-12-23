// MiningDuration markets can no longer be created (DOE-23: the miner of the end block picks the
// timestamp the market measures). Markets created before still resolve, trade and void, so tests
// of those paths create one through the test-only LegacyStateWriterFacet, exactly as
// ConditionManagerFacet.createConditionWithMetadata did before the type was disabled.
//
// This file registers no tests.

const { ethers } = require("hardhat");

const CREATE_LEGACY_MINING_DURATION = "createLegacyMiningDuration(bytes,uint8,string,bytes32)";

/** Cut the legacy MiningDuration creator into `diamondAddress` and return it at that address. */
async function addLegacyMiningDurationCreator(diamondAddress, owner) {
  const facet = await (await ethers.getContractFactory("LegacyStateWriterFacet")).deploy();
  await facet.deployed();
  const cut = [{ facetAddress: facet.address, action: 0 /* Add */, functionSelectors: [facet.interface.getSighash(CREATE_LEGACY_MINING_DURATION)] }];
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

module.exports = { addLegacyMiningDurationCreator, createLegacyMiningDuration };
