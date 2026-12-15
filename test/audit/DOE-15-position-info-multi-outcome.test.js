// CertiK DOE-15 (LOW) — getPositionInfo reverts for every multi-outcome position
// ----------------------------------------------------------------------------
// STATUS: FIXED (SCRUM-492) — `getPositionInfo` uses the non-reverting
// `LibPositionRegistry.tryGetComplement` and returns complement 0 for a market with three or more
// outcomes. `getComplement` itself still reverts `InvalidComplement` there.

const { expect } = require("chai");
const { ethers } = require("hardhat");
const { setupAuditFixture, UNIT } = require("../utils/auditFixture.js");
const { getConditionId, getCollectionId, getPositionId } = require("../utils/ctfUtils.js");
const { isolateChainState, snapshotFixture } = require("../utils/oracleAuditFixture.js");

const ROOT = ethers.constants.HashZero;

const load = snapshotFixture(async () => {
  const ctx = await setupAuditFixture();
  return { ...ctx, marketData: await ethers.getContractAt("MarketDataFacet", ctx.diamondAddress) };
});

describe("CertiK DOE-15 (LOW) — getPositionInfo on multi-outcome markets", function () {
  this.timeout(300_000);
  isolateChainState();

  for (const outcomes of [3, 5]) {
    it(`FIX VERIFIED — returns the full record for each of ${outcomes} outcomes, with complement 0 (pre-fix: InvalidComplement)`, async function () {
      const ctx = await load();
      const { owner } = ctx.signers;
      const { conditionMgr, conditionalTokens, collateral } = ctx.contracts;
      const questionId = ethers.utils.formatBytes32String(`doe-15-${outcomes}`);
      const conditionId = getConditionId(owner.address, questionId, outcomes);
      await conditionMgr.connect(owner).createCondition(owner.address, questionId, outcomes, "ipfs://doe-15");
      const partition = [...Array(outcomes).keys()].map((i) => 1 << i);
      await conditionalTokens.connect(owner).splitPosition(collateral.address, ROOT, conditionId, partition, UNIT);

      for (const indexSet of partition) {
        const id = getPositionId(collateral.address, await getCollectionId(ROOT, conditionId, indexSet, ethers.provider));
        const info = await ctx.marketData.getPositionInfo(id);
        expect(info.conditionId).to.equal(conditionId);
        expect(info.collateralToken).to.equal(collateral.address);
        expect(info.unit).to.equal(UNIT);
        expect(info.complementId).to.equal(0);
        expect(info.metadata.positionIds.length).to.equal(outcomes);
        await expect(ctx.marketData.getComplement(id)).to.be.revertedWith("InvalidComplement()");
      }
    });
  }

  it("a binary market still returns both complements", async function () {
    const ctx = await load();
    const { positionIdA, positionIdB } = ctx.market;
    expect((await ctx.marketData.getPositionInfo(positionIdA)).complementId).to.equal(positionIdB);
    expect((await ctx.marketData.getPositionInfo(positionIdB)).complementId).to.equal(positionIdA);
  });

  it("an unregistered position still reverts InvalidPositionId", async function () {
    const ctx = await load();
    await expect(ctx.marketData.getPositionInfo(12345)).to.be.revertedWith("InvalidPositionId()");
  });
});
