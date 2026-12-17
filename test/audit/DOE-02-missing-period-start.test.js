// CertiK DOE-02 (MEDIUM) — missing retarget history allows a noncanonical target at the first
// difficulty boundary
// ----------------------------------------------------------------------------
// STATUS: FIXED (SCRUM-492) — `_verifyDifficulty` refuses a 2016-block boundary while the closing
// period's first timestamp is unknown (BlockHeaderOracle_PeriodStartMissing), and the owner
// supplies that block after a mid-period seed with `recordPeriodStart` (write-once; the header
// must carry the period's nBits and valid proof of work).
//
// Failure scenario (pre-fix)
//
//   Seeding with 17 headers from the middle of a period leaves the period's first timestamp
//   unknown, and at the next boundary the oracle fell back to Bitcoin's 4x clamp. Any header mined
//   against its own declared target within [prev/4, prev*4] was accepted, its nBits held for the
//   rest of the period, and a difficulty market resolving on that period paid the wrong outcome.
//
// Data: real mainnet headers across the −27.94% retarget at 689472 and the +5.92% one at 971712
// (test/data/orc002_retarget_689472/), with the first blocks of the periods they close
// (test/data/retarget_period_starts/). The forged boundary header is synthetic (regtest target).

const path = require("path");
const { expect } = require("chai");
const sc = require("../utils/syntheticChain.js");
const {
  isolateChainState,
  snapshotFixture,
  deployOracleAuditDiamond,
  initSyntheticOracle,
  loadRealHeaders,
  submitEach,
  PERIOD_STARTS,
  recordRealPeriodStart,
  recordSyntheticPeriodStart,
} = require("../utils/oracleAuditFixture.js");

const DOWN = loadRealHeaders(path.join(__dirname, "../data/orc002_retarget_689472/blocks-689438-689475.json"));
const DOWN_END = loadRealHeaders(path.join(__dirname, "../data/orc002_retarget_689472/blocks-689476-689478.json"));
const UP = loadRealHeaders(path.join(__dirname, "../data/orc002_retarget_689472/blocks-971695-971713-upward.json"));
const RING = sc.NUM_OF_BLOCK_HEADERS;
const BOUNDARY = 689472;
const PERIOD_START = BOUNDARY - sc.EPOCH_LENGTH; // 687456
const missing = (height) => `BlockHeaderOracle_PeriodStartMissing(${height})`;

/** Oracle seeded with the 17 real headers `from..from+16`, no period start recorded. */
const seeded = (fixture, from) =>
  snapshotFixture(async () => {
    const ctx = await deployOracleAuditDiamond();
    await (await ctx.oracle.initializeBlockHeaderOracle(fixture.headers(from, from + RING - 1), from)).wait();
    return ctx;
  });

const loadDown = seeded(DOWN, BOUNDARY - RING); // tip 689471, the last block of the period
const loadUp = seeded(UP, 971712 - RING); // tip 971711
const loadAcross = seeded(DOWN, 689475 - RING + 1); // 689459..689475: the boundary is inside the seed

describe("CertiK DOE-02 (MEDIUM) — missing period start at the first difficulty boundary", function () {
  this.timeout(300_000);
  isolateChainState();

  describe("the boundary is refused while the period start is unknown", function () {
    it("FIX VERIFIED — the real boundary block reverts PeriodStartMissing(687456) on both submission paths", async function () {
      const ctx = await loadDown();
      await expect(ctx.oracle.submitNextBlock(DOWN.byHeight[BOUNDARY])).to.be.revertedWith(missing(PERIOD_START));
      await expect(ctx.oracle.submitBatchBlocks(DOWN.headers(BOUNDARY, 689475))).to.be.revertedWith(missing(PERIOD_START));
      expect(await ctx.oracle.getCurrentBlockHeight()).to.equal(BOUNDARY - 1);
    });

    it("ATTACK BLOCKED — a mined header declaring a target inside the 4x clamp no longer passes the boundary", async function () {
      const ctx = await deployOracleAuditDiamond();
      const boundary = sc.EPOCH_LENGTH * 500;
      const init = await initSyntheticOracle(ctx, { startHeight: boundary - RING });
      const tip = init[init.length - 1];
      const forged = sc.nextHeader(tip, { nBits: sc.NBITS.REGTEST_HALF, tag: "doe02-forged" });
      // Pre-fix every check passed: linked, timely, 2x harder than the parent, PoW below its own target.
      const ratio = sc.contractTarget(tip.nBits) / sc.contractTarget(forged.nBits);
      expect(ratio >= 1n && ratio <= 4n).to.equal(true);
      expect(sc.passesBitcoinPow(forged, sc.POW_LIMIT.REGTEST)).to.equal(true);

      await expect(ctx.oracle.submitNextBlock(sc.toContract(forged))).to.be.revertedWith(missing(boundary - sc.EPOCH_LENGTH));

      // With the history recorded the exact rule applies, and the forged target is not the required one.
      await recordSyntheticPeriodStart(ctx, boundary, tip);
      await expect(ctx.oracle.submitNextBlock(sc.toContract(forged))).to.be.revertedWith("BlockHeaderOracle_UnexpectedDifficulty()");
      expect(await ctx.oracle.getCurrentBlockHeight()).to.equal(boundary - 1);
    });
  });

  describe("recordPeriodStart lets the real chain continue under the exact rule", function () {
    it("a refused boundary is recoverable: record 687456, then 689472..689475 are accepted", async function () {
      const ctx = await loadDown();
      await expect(ctx.oracle.submitNextBlock(DOWN.byHeight[BOUNDARY])).to.be.revertedWith(missing(PERIOD_START));

      const header = PERIOD_STARTS.byHeight[PERIOD_START];
      await expect(ctx.oracle.recordPeriodStart(header))
        .to.emit(await facetAt(ctx), "PeriodStartRecorded")
        .withArgs(PERIOD_START, header.blockHash, header.timestamp);
      expect(await ctx.oracleAdapter.getBlockTimestamp(PERIOD_START)).to.equal(header.timestamp);

      await submitEach(ctx, DOWN.headers(BOUNDARY, 689475));
      expect((await ctx.oracle.getBlockHeaderByNumber(BOUNDARY)).nBits).to.equal(0x171398ce);
    });

    it("the upward retarget 971712 is accepted after recording 969696", async function () {
      const ctx = await loadUp();
      await expect(ctx.oracle.submitNextBlock(UP.byHeight[971712])).to.be.revertedWith(missing(969696));
      await recordRealPeriodStart(ctx, 971712);
      await submitEach(ctx, UP.headers(971712, 971713));
      expect((await ctx.oracle.getBlockHeaderByNumber(971712)).nBits).to.equal(0x17020093);
    });

    it("a replay across a boundary inside the seed is refused until the older period start is recorded", async function () {
      const ctx = await loadAcross();
      const replay = [...DOWN.headers(BOUNDARY, 689475), ...DOWN_END.headers(689476, 689476)]; // forks at 689471
      await expect(ctx.oracle.submitBatchBlocks(replay)).to.be.revertedWith(missing(PERIOD_START));

      await recordRealPeriodStart(ctx, BOUNDARY);
      await ctx.oracle.submitBatchBlocks(replay);
      expect(await ctx.oracle.getCurrentBlockHeight()).to.equal(689476);
    });
  });

  describe("recordPeriodStart guards", function () {
    const good = () => PERIOD_STARTS.byHeight[PERIOD_START];

    it("only the owner can record", async function () {
      const ctx = await loadDown();
      await expect(ctx.oracle.connect(ctx.signers.attacker).recordPeriodStart(good())).to.be.revertedWith("NotContractOwner()");
    });

    it("refuses an uninitialised oracle, a height off the 2016 grid and a height above the tip", async function () {
      const fresh = await deployOracleAuditDiamond();
      await expect(fresh.oracle.recordPeriodStart(good())).to.be.revertedWith("BlockHeaderOracle_InvalidPeriodStart()");
      await expect(fresh.oracle.recordPeriodStart({ ...good(), blockNumber: 0 })).to.be.revertedWith(
        "BlockHeaderOracle_InvalidPeriodStart()"
      );

      const ctx = await loadDown();
      for (const blockNumber of [PERIOD_START + 1, BOUNDARY]) {
        await expect(ctx.oracle.recordPeriodStart({ ...good(), blockNumber })).to.be.revertedWith(
          "BlockHeaderOracle_InvalidPeriodStart()"
        );
      }
    });

    it("is write-once, for a supplied period start and for one the oracle stored itself", async function () {
      const ctx = await loadAcross();
      await recordRealPeriodStart(ctx, BOUNDARY);
      await expect(ctx.oracle.recordPeriodStart(good())).to.be.revertedWith("BlockHeaderOracle_PeriodStartAlreadyRecorded()");
      await expect(ctx.oracle.recordPeriodStart(DOWN.byHeight[BOUNDARY])).to.be.revertedWith(
        "BlockHeaderOracle_PeriodStartAlreadyRecorded()"
      );
    });

    it("refuses a header of another period (nBits) and a header without its proof of work", async function () {
      const ctx = await loadDown();
      const otherPeriod = { ...PERIOD_STARTS.byHeight[969696], blockNumber: PERIOD_START };
      await expect(ctx.oracle.recordPeriodStart(otherPeriod)).to.be.revertedWith("BlockHeaderOracle_UnexpectedDifficulty()");
      const unmined = { ...good(), timestamp: good().timestamp + 1 };
      await expect(ctx.oracle.recordPeriodStart(unmined)).to.be.revertedWith("BlockHeaderOracle_InvalidBlockHash()");
    });

    it("refuses a period none of the stored headers belongs to", async function () {
      const ctx = await loadDown();
      const older = { ...good(), blockNumber: PERIOD_START - sc.EPOCH_LENGTH };
      await expect(ctx.oracle.recordPeriodStart(older)).to.be.revertedWith("ValueOutOfRange()");
    });
  });
});

/** The facet ABI at the Diamond address: the library events are declared there. */
async function facetAt(ctx) {
  const { ethers } = require("hardhat");
  return new ethers.Contract(
    ctx.diamondAddress,
    ["event PeriodStartRecorded(uint256 indexed height, bytes32 blockHash, uint32 timestamp)"],
    ctx.signers.owner
  );
}
