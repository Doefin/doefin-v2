// CertiK DOE-27 (LOW) — a market whose answer Bitcoin already knows can be created while the oracle lags
// ----------------------------------------------------------------------------
// STATUS: FIXED (SCRUM-492, CertiK round 2) — a difficulty market's deciding block must be more than
// LibConditionMetadata.CREATION_LAG_MARGIN_BLOCKS (36) past the oracle's tip, not just past it.
//
// createConditionWithMetadata compares the target with the ORACLE's height. The staleness limit
// (ORC-006) only bounds the age of the oracle's newest header, so Bitcoin can be a few blocks ahead
// while the check passes. CertiK's case: the deciding block of the target's period (the last block of
// the period before) is already mined, the oracle is one block behind it, and the market is created
// with its answer known. It needs the market-maker role. The MiningDuration form of the finding (a
// start height Bitcoin has already mined) cannot arise: that type is no longer created (DOE-23).

const { expect } = require("chai");
const { ethers } = require("hardhat");
const {
  isolateChainState,
  snapshotFixture,
  deployOracleAuditDiamond,
  initSyntheticOracle,
  createThreshold,
  createRange,
} = require("../utils/oracleAuditFixture.js");

const PERIOD = 2016;
const NEXT = 401 * PERIOD; // 808416, the first block of the target's period
const DECIDING = NEXT - 1; // its difficulty is fixed once this block is mined
const MARGIN = 36;
const SEED = 17; // headers in the oracle's initial buffer

const load = snapshotFixture(deployOracleAuditDiamond);

/** A fresh oracle (newest header 10 minutes old) whose tip is `tip`, with a 1-hour staleness limit. */
async function oracleAt(tip) {
  const ctx = await load();
  const admin = await ethers.getContractAt("AdminConfigFacet", ctx.diamondAddress);
  await (await admin.connect(ctx.signers.owner).setMaxOracleStaleness(3600)).wait();
  await initSyntheticOracle(ctx, { startHeight: tip - SEED + 1, fresh: true });
  expect(await ctx.oracle.getCurrentBlockHeight()).to.equal(tip);
  return ctx;
}

const DECIDED = "OracleAdapter_DifficultyAlreadyDecided()";

describe("CertiK DOE-27 (LOW) — difficulty markets need a lead over the oracle's tip", function () {
  this.timeout(300_000);
  isolateChainState();

  it("ATTACK BLOCKED — CertiK's case: Bitcoin has mined the deciding block, the oracle is one behind and fresh; creation reverts [pre-fix: created]", async function () {
    const ctx = await oracleAt(DECIDING - 1);
    await expect(createThreshold(ctx, 1, NEXT + 4)).to.be.revertedWith(DECIDED);
    await expect(createRange(ctx, NEXT + 4, [4])).to.be.revertedWith(DECIDED);
  });

  it(`refused with the deciding block ${MARGIN} past the tip [pre-fix: created]`, async function () {
    const ctx = await oracleAt(DECIDING - MARGIN);
    await expect(createThreshold(ctx, 1, NEXT)).to.be.revertedWith(DECIDED);
    await expect(createThreshold(ctx, 1, NEXT + PERIOD - 1)).to.be.revertedWith(DECIDED); // the period's last block
  });

  it(`created with the deciding block ${MARGIN + 1} past the tip, threshold and range alike`, async function () {
    const ctx = await oracleAt(DECIDING - MARGIN - 1);
    const { conditionId } = await createThreshold(ctx, 1, NEXT);
    expect(await ctx.oracleAdapter.getTradingCutoffBlock(conditionId)).to.equal(DECIDING);
    await createRange(ctx, NEXT + 4, [4]);
  });

  it("the margin only moves the boundary: next to it, a target one period further is created", async function () {
    const ctx = await oracleAt(DECIDING - 1);
    const { conditionId } = await createThreshold(ctx, 1, NEXT + PERIOD);
    expect(await ctx.oracleAdapter.getTradingCutoffBlock(conditionId)).to.equal(DECIDING + PERIOD);
  });
});
