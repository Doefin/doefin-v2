// CertiK DOE-18 (INFORMATIONAL) — a resolved condition could still be marked cancelled
// ----------------------------------------------------------------------------
// STATUS: FIXED (SCRUM-492, CertiK round 2) — cancelCondition reverts ConditionAlreadyResolved once the
// condition has a payout.
//
// After its resolver reported, the creator or the owner could still call cancelCondition. It set
// active = false and emitted ConditionCancelled, so indexers and interfaces saw a market that was
// both resolved and cancelled. Payouts and redemption were unaffected.

const { expect } = require("chai");
const { ethers } = require("hardhat");
const { deployDiamond } = require("../../scripts/deploy.js");
const { getConditionId } = require("../utils/ctfUtils.js");

describe("CertiK DOE-18 (INFORMATIONAL) — a resolved condition cannot be cancelled", function () {
  let owner, resolver, conditionManager, ctf;

  beforeEach(async function () {
    [owner, resolver] = await ethers.getSigners();
    const diamondAddress = await deployDiamond();
    conditionManager = await ethers.getContractAt("ConditionManagerFacet", diamondAddress);
    ctf = await ethers.getContractAt("ConditionalTokensFacet", diamondAddress);
  });

  async function condition(tag) {
    const questionId = ethers.utils.id(tag);
    await (await conditionManager.connect(owner).createCondition(resolver.address, questionId, 2, `ipfs://${tag}`)).wait();
    return { questionId, conditionId: getConditionId(resolver.address, questionId, 2) };
  }

  it("FIX VERIFIED — after the resolver reports, cancelCondition reverts and the condition stays active [pre-fix: cancelled, ConditionCancelled emitted]", async function () {
    const { questionId, conditionId } = await condition("doe18-resolved");
    await (await ctf.connect(resolver).reportPayouts(questionId, [1, 0])).wait();

    await expect(conditionManager.connect(owner).cancelCondition(conditionId)).to.be.revertedWith("ConditionAlreadyResolved()");
    expect((await conditionManager.getCondition(conditionId)).active).to.equal(true);
  });

  it("CONTROL — an unresolved condition is cancelled as before", async function () {
    const { conditionId } = await condition("doe18-open");
    await expect(conditionManager.connect(owner).cancelCondition(conditionId))
      .to.emit(conditionManager, "ConditionCancelled")
      .withArgs(conditionId, owner.address);
    expect((await conditionManager.getCondition(conditionId)).active).to.equal(false);
  });
});
