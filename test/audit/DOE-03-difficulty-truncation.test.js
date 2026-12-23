// CertiK DOE-03 (MEDIUM) — integer difficulty truncation pays the wrong side of a threshold market
// ----------------------------------------------------------------------------
// STATUS: FIXED (SCRUM-492) — a DifficultyThreshold question is resolved on the exact ratio
// (`BlockHeaderUtils.exceedsDifficulty`): Yes when the quotient is greater than the threshold, or
// equal to it with a remainder.
//
// Failure scenario (pre-fix)
//
//   `BASE_DIFFICULTY_TARGET / target` was rounded down before `> threshold`. A difficulty above the
//   threshold by less than 1 rounded to the threshold itself and the market paid No.
//
// Data: real mainnet headers 42312..42350. Block 42336 has difficulty 3.78, so "difficulty > 3" is
// true while its integer part equals 3. 0x1b0404cb (16307.42) is the report's own example.

const path = require("path");
const { expect } = require("chai");
const { ethers } = require("hardhat");
const sc = require("../utils/syntheticChain.js");
const {
  isolateChainState,
  snapshotFixture,
  deployOracleAuditDiamond,
  createLegacyThreshold, // no 36-block lead (DOE-27): these headers start too close to the boundary
  createLegacyRange,
  payouts,
  submitEach,
  loadRealHeaders,
  recordRealPeriodStart,
} = require("../utils/oracleAuditFixture.js");

const REAL = loadRealHeaders(path.join(__dirname, "../data/orc001_real_pow_2010/blocks-42312-42350.json"));
const TARGET = 42336;

const loadReal = snapshotFixture(async () => {
  const ctx = await deployOracleAuditDiamond();
  await (await ctx.oracle.initializeBlockHeaderOracle(REAL.headers(42312, 42328), 42312)).wait();
  await recordRealPeriodStart(ctx, TARGET);
  return ctx;
});

describe("CertiK DOE-03 (MEDIUM) — difficulty truncation in threshold markets", function () {
  this.timeout(300_000);
  isolateChainState();

  it("fixture sanity — block 42336 has integer difficulty 3 and a fractional part", function () {
    const target = sc.contractTarget(REAL.byHeight[TARGET].nBits);
    expect(sc.BASE_DIFFICULTY_TARGET / target).to.equal(3n);
    expect(sc.BASE_DIFFICULTY_TARGET % target > 0n).to.equal(true);
  });

  it("FIX VERIFIED — real difficulty 3.78: '> 3' pays Yes (pre-fix: No), '> 2' Yes, '> 4' No", async function () {
    const ctx = await loadReal();
    const over2 = await createLegacyThreshold(ctx, 2, TARGET);
    const over3 = await createLegacyThreshold(ctx, 3, TARGET);
    const over4 = await createLegacyThreshold(ctx, 4, TARGET);
    const range = await createLegacyRange(ctx, TARGET, [3, 4]);

    await submitEach(ctx, REAL.headers(42329, TARGET + sc.SETTLEMENT_DELAY));

    expect(await payouts(ctx, over2.conditionId)).to.deep.equal([0, 1]);
    expect(await payouts(ctx, over3.conditionId)).to.deep.equal([0, 1]);
    expect(await payouts(ctx, over4.conditionId)).to.deep.equal([1, 0]);
    // Range markets are unaffected by the rounding: 3.78 is in [3, 4).
    expect(await payouts(ctx, range.conditionId)).to.deep.equal([0, 1, 0]);
  });

  describe("exceedsDifficulty", function () {
    let utils;
    before(async function () {
      utils = await (await ethers.getContractFactory("BlockHeaderUtilsHarness")).deploy();
      await utils.deployed();
    });

    it("the report's example: 0x1b0404cb (16307.42) exceeds 16307 but not 16308", async function () {
      expect(await utils.exceedsDifficulty(0x1b0404cb, 16306)).to.equal(true);
      expect(await utils.exceedsDifficulty(0x1b0404cb, 16307)).to.equal(true);
      expect(await utils.exceedsDifficulty(0x1b0404cb, 16308)).to.equal(false);
    });

    it("an exact integer difficulty does not exceed itself: 0x1d00ffff is exactly 1", async function () {
      expect(await utils.exceedsDifficulty(0x1d00ffff, 0)).to.equal(true);
      expect(await utils.exceedsDifficulty(0x1d00ffff, 1)).to.equal(false);
      // 0x1c00ffff is exactly 256 times harder.
      expect(await utils.exceedsDifficulty(0x1c00ffff, 255)).to.equal(true);
      expect(await utils.exceedsDifficulty(0x1c00ffff, 256)).to.equal(false);
    });

    it("agrees with the exact rational comparison around every real boundary's difficulty", async function () {
      const { boundaries } = require("../data/retarget_boundaries/boundaries.json");
      for (const { boundaryBlock } of boundaries) {
        const target = sc.contractTarget(boundaryBlock.bits);
        const quotient = sc.BASE_DIFFICULTY_TARGET / target;
        for (const threshold of [quotient - 1n, quotient, quotient + 1n]) {
          expect(await utils.exceedsDifficulty(boundaryBlock.bits, threshold), `${boundaryBlock.height} > ${threshold}`).to.equal(
            sc.BASE_DIFFICULTY_TARGET > threshold * target
          );
        }
      }
    });

    it("a zero target reverts InvalidTargetNBits", async function () {
      await expect(utils.exceedsDifficulty(0, 1)).to.be.revertedWith("BlockHeaderOracle_InvalidTargetNBits()");
    });
  });
});
