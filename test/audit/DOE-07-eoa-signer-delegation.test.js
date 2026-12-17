// CertiK DOE-07 (LOW) — an EOA can delegate order signing through the smart-wallet path
// ----------------------------------------------------------------------------
// STATUS: FIXED (SCRUM-492) — enabling a signer needs a caller with contract code
// (`SignerRegistrationRequiresContract`), and a type-1 order needs a maker with contract code
// (`InvalidOrderSignature`), which also covers registrations made before the fix.
//
// Failure scenario (pre-fix)
//
//   `registerOrderSigner` recorded any caller's delegation and type-1 verification accepted the
//   registered signer without looking at the maker, so an ordinary EOA could hand standing order
//   authority to another key through a mechanism documented for smart-contract wallets.

const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { setupAuditFixture, UNIT } = require("../utils/auditFixture.js");
const { isolateChainState, snapshotFixture } = require("../utils/oracleAuditFixture.js");

const SETTLEMENT_STORAGE_SLOT = ethers.BigNumber.from("0x64c68d972e7973d67b3a4864d703698d4e21d9d908bc1bd1efd81958c7afd900");
const REGISTERED_SIGNERS_FIELD = 5; // SettlementStorage.registeredOrderSigners (storage snapshot)
const AMOUNT = UNIT.mul(10);

const load = snapshotFixture(setupAuditFixture);

const mapSlot = (key, slot) =>
  ethers.utils.keccak256(ethers.utils.defaultAbiCoder.encode(["address", "bytes32"], [key, ethers.utils.hexZeroPad(ethers.utils.hexlify(slot), 32)]));

/** Write `registeredOrderSigners[maker][signer] = true` directly: a registration from before the fix. */
async function forceRegistration(ctx, maker, signer) {
  const slot = mapSlot(signer, mapSlot(maker, SETTLEMENT_STORAGE_SLOT.add(REGISTERED_SIGNERS_FIELD)));
  await network.provider.send("hardhat_setStorageAt", [ctx.diamondAddress, slot, ethers.utils.hexZeroPad("0x01", 32)]);
  return slot;
}

/** A sell order of `maker` signed by `signer`. */
async function delegatedOrder(ctx, maker, signer) {
  const order = ctx.helpers.makeOrder(maker, ctx.market.positionIdA, 1, AMOUNT, UNIT.div(2), { signer: signer.address });
  return { order, sig: await ctx.helpers.signOrder(signer, order), hash: await ctx.contracts.sigVerifier.getOrderHash(order) };
}

/** A deployed wallet whose own EIP-1271 check always refuses, so only a registration can make its orders valid. */
async function wallet(ctx) {
  const contract = await (await ethers.getContractFactory("MockERC1271Wallet")).deploy(false);
  await network.provider.send("hardhat_setBalance", [contract.address, "0xde0b6b3a7640000"]);
  return ethers.getImpersonatedSigner(contract.address);
}

/** A view call's custom error arrives decoded on the exception, which `revertedWith` does not read. */
async function expectInvalidSignature(sigVerifier, order, sig, hash) {
  const error = await sigVerifier.verifyOrderSignature(order, sig, 1).then(() => null, (e) => e);
  expect(error, "expected a revert").to.not.equal(null);
  expect([error.errorName, ...(error.errorArgs ?? [])]).to.deep.equal(["InvalidOrderSignature", hash]);
}

describe("CertiK DOE-07 (LOW) — order-signer delegation is for contract wallets", function () {
  this.timeout(300_000);
  isolateChainState();

  it("FIX VERIFIED — an EOA cannot enable a signer (pre-fix: accepted)", async function () {
    const ctx = await load();
    const { seller, attacker } = ctx.signers;
    const { sigVerifier } = ctx.contracts;
    await expect(sigVerifier.connect(seller).registerOrderSigner(attacker.address, true)).to.be.revertedWith(
      "SignerRegistrationRequiresContract()"
    );
    expect(await sigVerifier.isRegisteredSigner(seller.address, attacker.address)).to.equal(false);
  });

  it("FIX VERIFIED — an EOA registration from before the fix authorizes nothing (pre-fix: the order settles)", async function () {
    const ctx = await load();
    const { seller, attacker, operator } = ctx.signers;
    const { sigVerifier, settlement } = ctx.contracts;
    const slot = await forceRegistration(ctx, seller.address, attacker.address);

    const { order, sig, hash } = await delegatedOrder(ctx, seller.address, attacker);
    await expectInvalidSignature(sigVerifier, order, sig, hash);
    await expect(settlement.connect(operator).fillOrder(order, sig, 1, AMOUNT, 0)).to.be.revertedWith(`InvalidOrderSignature("${hash}")`);
    expect(await sigVerifier.isRegisteredSigner(seller.address, attacker.address)).to.equal(false);

    // Revocation stays open to the EOA and clears the record.
    await sigVerifier.connect(seller).registerOrderSigner(attacker.address, false);
    expect(await ethers.provider.getStorageAt(ctx.diamondAddress, slot)).to.equal(ethers.constants.HashZero);
  });

  it("an EOA's own type-0 order still settles, and its type-1 order is refused by name", async function () {
    const ctx = await load();
    const { seller, operator } = ctx.signers;
    const { settlement } = ctx.contracts;
    const { order, sig, hash } = await delegatedOrder(ctx, seller.address, seller);
    await expect(settlement.connect(operator).fillOrder(order, sig, 1, AMOUNT, 0)).to.be.revertedWith(`InvalidOrderSignature("${hash}")`);
    await settlement.connect(operator).fillOrder(order, sig, 0, AMOUNT, 0);
  });

  // Settlement of delegated orders through real Safes is covered by test/utils/safeSettlementFixture.js users.
  it("a contract wallet's registered signer is accepted until the wallet revokes it", async function () {
    const ctx = await load();
    const { attacker: delegate } = ctx.signers;
    const { sigVerifier } = ctx.contracts;
    const scw = await wallet(ctx);
    const { order, sig, hash } = await delegatedOrder(ctx, scw.address, delegate);
    await expectInvalidSignature(sigVerifier, order, sig, hash);

    await sigVerifier.connect(scw).registerOrderSigner(delegate.address, true);
    expect(await sigVerifier.isRegisteredSigner(scw.address, delegate.address)).to.equal(true);
    expect(await sigVerifier.verifyOrderSignature(order, sig, 1)).to.equal(true);

    await sigVerifier.connect(scw).registerOrderSigner(delegate.address, false);
    await expectInvalidSignature(sigVerifier, order, sig, hash);
  });
});
