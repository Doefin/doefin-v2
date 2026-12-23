// CertiK DOE-17 (INFORMATIONAL) — the Diamond did not claim IMarketData over ERC-165
// ----------------------------------------------------------------------------
// STATUS: FIXED (SCRUM-492, CertiK round 2) — DiamondInit registers IMarketData, and CertiKRound2Init
// sets the flag on a Diamond deployed before.
//
// MarketDataFacet implements the whole of IMarketData, but supportsInterface(0xacd3c055) answered
// false, so an integration that checks ERC-165 first would refuse working functions. IOracleAdapter
// stays unregistered on purpose: OracleAdapterFacet does not implement it, and it declares
// reportOutcome and linkConditionToFeed, which the Diamond does not route.

const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { deployDiamond } = require("../../scripts/deploy.js");

const DIAMOND_STORAGE = ethers.utils.id("diamond.standard.diamond.storage");
const SUPPORTED_INTERFACES_OFFSET = 3; // LibDiamond.DiamondStorage.supportedInterfaces

async function interfaceOf(name) {
  const { abi } = await artifacts.readArtifact(name);
  const iface = new ethers.utils.Interface(abi);
  const selectors = Object.keys(iface.functions).map((sig) => iface.getSighash(sig));
  const id = selectors.map((s) => ethers.BigNumber.from(s)).reduce((a, b) => a.xor(b));
  return { selectors, id: ethers.utils.hexZeroPad(id.toHexString(), 4) };
}

function supportedInterfaceSlot(interfaceId) {
  const base = ethers.BigNumber.from(DIAMOND_STORAGE).add(SUPPORTED_INTERFACES_OFFSET);
  return ethers.utils.keccak256(ethers.utils.defaultAbiCoder.encode(["bytes4", "uint256"], [interfaceId, base]));
}

describe("CertiK DOE-17 (INFORMATIONAL) — the Diamond claims IMarketData", function () {
  let owner, diamondAddress, loupe, marketData, oracleAdapter;

  before(async function () {
    [owner] = await ethers.getSigners();
    diamondAddress = await deployDiamond();
    loupe = await ethers.getContractAt("DiamondLoupeFacet", diamondAddress);
    marketData = await interfaceOf("IMarketData");
    oracleAdapter = await interfaceOf("IOracleAdapter");
  });

  it("FIX VERIFIED — a new Diamond answers true for IMarketData (0xacd3c055) [pre-fix: false]", async function () {
    expect(marketData.id).to.equal("0xacd3c055");
    expect(await loupe.supportsInterface(marketData.id)).to.equal(true);
  });

  it("the claim is true: every IMarketData function is routed", async function () {
    for (const selector of marketData.selectors) {
      expect(await loupe.facetAddress(selector), selector).to.not.equal(ethers.constants.AddressZero);
    }
  });

  it("IOracleAdapter is not claimed: two of its functions are not routed", async function () {
    expect(await loupe.supportsInterface(oracleAdapter.id)).to.equal(false);
    const unrouted = [];
    for (const selector of oracleAdapter.selectors) {
      if ((await loupe.facetAddress(selector)) === ethers.constants.AddressZero) unrouted.push(selector);
    }
    const iface = new ethers.utils.Interface((await artifacts.readArtifact("IOracleAdapter")).abi);
    expect(unrouted.sort()).to.deep.equal(
      [iface.getSighash("reportOutcome"), iface.getSighash("linkConditionToFeed")].sort()
    );
  });

  it("UPGRADE — CertiKRound2Init sets the flag on a Diamond deployed before the fix", async function () {
    await network.provider.send("hardhat_setStorageAt", [diamondAddress, supportedInterfaceSlot(marketData.id), ethers.constants.HashZero]);
    expect(await loupe.supportsInterface(marketData.id)).to.equal(false); // as before the fix

    const init = await (await ethers.getContractFactory("CertiKRound2Init")).deploy();
    const cut = await ethers.getContractAt("IDiamondCut", diamondAddress);
    await (await cut.connect(owner).diamondCut([], init.address, init.interface.encodeFunctionData("init"))).wait();
    expect(await loupe.supportsInterface(marketData.id)).to.equal(true);
  });
});
