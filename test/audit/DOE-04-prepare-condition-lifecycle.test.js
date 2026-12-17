// CertiK DOE-04 (LOW) — prepareCondition creates a condition outside the managed lifecycle
// ----------------------------------------------------------------------------
// STATUS: FIXED (SCRUM-492) — `ConditionalTokensFacet.prepareCondition` writes the same condition
// record as `ConditionManagerFacet.createCondition`.
//
// Failure scenario (pre-fix)
//
//   The raw entry point wrote no record, so `active` was false and `creator` zero. Collateral could
//   be split into the condition's positions, but every order on them reverted ConditionNotActive,
//   and neither cancelCondition nor voidCondition accepted the condition.

const { expect } = require("chai");
const { ethers } = require("hardhat");
const { setupAuditFixture, UNIT } = require("../utils/auditFixture.js");
const { getConditionId, getCollectionId, getPositionId } = require("../utils/ctfUtils.js");
const { isolateChainState, snapshotFixture } = require("../utils/oracleAuditFixture.js");

const ROOT = ethers.constants.HashZero;
const AMOUNT = UNIT.mul(10);

const load = snapshotFixture(async () => {
  const ctx = await setupAuditFixture();
  const { owner, seller, attacker: resolver } = ctx.signers;
  const { conditionalTokens, erc1155Facet, collateral } = ctx.contracts;
  const questionId = ethers.utils.formatBytes32String("doe-04");
  const conditionId = getConditionId(resolver.address, questionId, 2);
  const tx = await conditionalTokens.connect(owner).prepareCondition(resolver.address, questionId, 2);
  const position = getPositionId(collateral.address, await getCollectionId(ROOT, conditionId, 1, ethers.provider));
  await conditionalTokens.connect(owner).splitPosition(collateral.address, ROOT, conditionId, [1, 2], AMOUNT);
  await erc1155Facet.connect(owner).safeTransferFrom(owner.address, seller.address, position, AMOUNT, "0x");
  return { ...ctx, questionId, conditionId, position, resolver, tx };
});

/** The seller's signed order for the prepared condition, as a fill by the operator. */
async function fill(ctx) {
  const { operator, seller } = ctx.signers;
  const order = ctx.helpers.makeOrder(seller.address, ctx.position, 1, AMOUNT, UNIT.div(2));
  const sig = await ctx.helpers.signOrder(seller, order);
  return ctx.contracts.settlement.connect(operator).fillOrder(order, sig, 0, AMOUNT, 0);
}

describe("CertiK DOE-04 (LOW) — prepareCondition and the managed lifecycle", function () {
  this.timeout(300_000);
  isolateChainState();

  it("FIX VERIFIED — writes the record and announces it like createCondition", async function () {
    const ctx = await load();
    const { owner } = ctx.signers;
    const { conditionMgr } = ctx.contracts;
    const record = await conditionMgr.getCondition(ctx.conditionId);
    expect(record.oracle).to.equal(ctx.resolver.address);
    expect(record.questionId).to.equal(ctx.questionId);
    expect(record.outcomeSlotCount).to.equal(2);
    expect(record.metadataURI).to.equal("");
    expect(record.active).to.equal(true);
    expect(record.creator).to.equal(owner.address);
    await expect(ctx.tx)
      .to.emit(conditionMgr.attach(ctx.diamondAddress), "ConditionCreated")
      .withArgs(ctx.conditionId, ctx.resolver.address, ctx.questionId, 2, "", owner.address);
  });

  it("FIX VERIFIED — an order on its position settles (pre-fix: ConditionNotActive)", async function () {
    const ctx = await load();
    const before = await ctx.contracts.collateral.balanceOf(ctx.signers.seller.address);
    await (await fill(ctx)).wait();
    expect((await ctx.contracts.collateral.balanceOf(ctx.signers.seller.address)).sub(before)).to.equal(AMOUNT.div(2));
  });

  it("FIX VERIFIED — it can be cancelled and voided (pre-fix: ConditionDoesNotExist)", async function () {
    const ctx = await load();
    const { owner, seller } = ctx.signers;
    const { conditionMgr, conditionalTokens, collateral } = ctx.contracts;
    await conditionMgr.connect(owner).cancelCondition(ctx.conditionId);
    await expect(fill(ctx)).to.be.revertedWith("ConditionNotActive()");
    await expect(conditionalTokens.connect(ctx.resolver).reportPayouts(ctx.questionId, [1, 0])).to.be.revertedWith("ConditionNotActive()");

    await conditionMgr.connect(owner).voidCondition(ctx.conditionId);
    const before = await collateral.balanceOf(seller.address);
    await conditionalTokens.connect(seller).redeemPositions(collateral.address, ROOT, ctx.conditionId, [1]);
    expect((await collateral.balanceOf(seller.address)).sub(before)).to.equal(AMOUNT.div(2));
  });

  it("its resolver still resolves it", async function () {
    const ctx = await load();
    await ctx.contracts.conditionalTokens.connect(ctx.resolver).reportPayouts(ctx.questionId, [1, 0]);
    expect((await ctx.contracts.conditionalTokens.getPayoutNumerators(ctx.conditionId)).map(Number)).to.deep.equal([1, 0]);
  });
});
