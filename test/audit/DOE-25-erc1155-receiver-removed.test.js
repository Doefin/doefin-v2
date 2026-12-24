// CertiK DOE-25 (LOW) — the Diamond accepted any ERC-1155 token and had no way to return it
// ----------------------------------------------------------------------------
// STATUS: FIXED (SCRUM-492, CertiK round 2) — ERC1155ReceiverFacet is gone: deploy.js and
// deploy-safe-owned.js no longer cut it, DiamondInit no longer registers IERC1155TokenReceiver, and
// the round-2 cut removes both functions from a deployed Diamond, with CertiKRound2Init clearing the
// interface flag.
//
// The facet answered every onERC1155Received / onERC1155BatchReceived with the acceptance selector,
// so another ERC-1155 contract's safe transfer to the Diamond succeeded, and the tokens stayed there:
// the protocol has no accounting or withdrawal for outside ERC-1155 tokens. The Diamond's own
// position transfers never reached the facet: LibERC1155 skips the check when the recipient is the
// Diamond itself (CTF-008), and CTF-008 (c) runs Mint and Merge settlement without the facet.

const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { deployDiamond } = require("../../scripts/deploy.js");

const RECEIVER_FUNCTIONS = ["onERC1155Received", "onERC1155BatchReceived"];
const DIAMOND_STORAGE = ethers.utils.id("diamond.standard.diamond.storage");
const SUPPORTED_INTERFACES_OFFSET = 3; // LibDiamond.DiamondStorage.supportedInterfaces

/** The storage slot of supportedInterfaces[interfaceId] in the Diamond. */
function supportedInterfaceSlot(interfaceId) {
  const base = ethers.BigNumber.from(DIAMOND_STORAGE).add(SUPPORTED_INTERFACES_OFFSET);
  return ethers.utils.keccak256(
    ethers.utils.defaultAbiCoder.encode(["bytes4", "uint256"], [interfaceId, base])
  );
}

describe("CertiK DOE-25 (LOW) — the Diamond no longer accepts outside ERC-1155 tokens", function () {
  let owner, user, diamondAddress, loupe, receiver, receiverInterfaceId, external;

  before(async function () {
    [owner, user] = await ethers.getSigners();
    diamondAddress = await deployDiamond();
    loupe = await ethers.getContractAt("DiamondLoupeFacet", diamondAddress);
    receiver = await ethers.getContractAt("IERC1155TokenReceiver", diamondAddress);
    receiverInterfaceId = RECEIVER_FUNCTIONS.map((fn) => ethers.BigNumber.from(receiver.interface.getSighash(fn)))
      .reduce((a, b) => a.xor(b))
      .toHexString();
    external = await (await ethers.getContractFactory("ERC1155Mock")).deploy();
    await external.mint(user.address, 1, 100, "0x");
  });

  it("FIX VERIFIED — a new Diamond routes neither receiver function and does not claim the interface", async function () {
    for (const fn of RECEIVER_FUNCTIONS) {
      expect(await loupe.facetAddress(receiver.interface.getSighash(fn))).to.equal(ethers.constants.AddressZero);
    }
    expect(receiverInterfaceId).to.equal("0x4e2312e0"); // the ERC-1155 receiver interface id
    expect(await loupe.supportsInterface(receiverInterfaceId)).to.equal(false);
  });

  it("ATTACK BLOCKED — a safe transfer of an outside ERC-1155 token to the Diamond reverts in its fallback [pre-fix: accepted, and stuck]", async function () {
    // The token's acceptance check calls the Diamond, which routes neither receiver function:
    // its fallback reverts FunctionDoesNotExist and the token passes that reason on.
    await expect(external.connect(user).safeTransferFrom(user.address, diamondAddress, 1, 10, "0x")).to.be.revertedWith("FunctionDoesNotExist()");
    await expect(external.connect(user).safeBatchTransferFrom(user.address, diamondAddress, [1], [10], "0x")).to.be.revertedWith("FunctionDoesNotExist()");
    expect(await external.balanceOf(diamondAddress, 1)).to.equal(0);
    expect(await external.balanceOf(user.address, 1)).to.equal(100);
  });

  it("CONTROL — the same token moves to an account by both safe-transfer methods", async function () {
    await external.mint(user.address, 2, 100, "0x");
    await (await external.connect(user).safeTransferFrom(user.address, owner.address, 2, 10, "0x")).wait();
    expect(await external.balanceOf(owner.address, 2)).to.equal(10);
    await (await external.connect(user).safeBatchTransferFrom(user.address, owner.address, [2], [15], "0x")).wait();
    expect(await external.balanceOf(owner.address, 2)).to.equal(25);
    expect(await external.balanceOf(user.address, 2)).to.equal(75);
  });

  it("UPGRADE — CertiKRound2Init clears the interface flag a Diamond deployed before the fix still holds", async function () {
    const slot = supportedInterfaceSlot(receiverInterfaceId);
    await network.provider.send("hardhat_setStorageAt", [diamondAddress, slot, ethers.utils.hexZeroPad("0x01", 32)]);
    expect(await loupe.supportsInterface(receiverInterfaceId)).to.equal(true); // as before the fix

    const init = await (await ethers.getContractFactory("CertiKRound2Init")).deploy();
    const cut = await ethers.getContractAt("IDiamondCut", diamondAddress);
    await (await cut.connect(owner).diamondCut([], init.address, init.interface.encodeFunctionData("init"))).wait();

    expect(await loupe.supportsInterface(receiverInterfaceId)).to.equal(false);
    expect(await loupe.supportsInterface("0x01ffc9a7")).to.equal(true); // ERC-165 itself is untouched
  });
});
