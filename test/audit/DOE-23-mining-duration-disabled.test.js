// CertiK DOE-23 (MEDIUM) — the miner of a MiningDuration market's end block picks the winning bucket
// ----------------------------------------------------------------------------
// STATUS: FIXED (SCRUM-492, CertiK round 2) — createConditionWithMetadata refuses MiningDuration
// with OracleAdapter_QuestionTypeDisabled, as ORC-004 did for BlockCount. Markets created before
// the change still resolve as before, so the cut needs none pending.
//
// A MiningDuration market measures timestamp(start + n) − timestamp(start). Bitcoin lets the miner
// of the end block choose its timestamp anywhere above the median of the 11 blocks before it
// (median-time-past) and up to 2 hours ahead of network time. That range spans hours, so one miner,
// with no majority of the hash power, can choose the bucket:
//   - n <= 5: the start block is inside the end block's median window, so the end timestamp can be
//     earlier than the start's and the resolver reads a zero duration: bucket 0 (ORC-003,
//     "timestamp underflow");
//   - any n: the end timestamp moves the duration across a range of hours (below).
//
// Root cause: contracts/libraries/LibOracleAdapter.sol (_resolveMiningDurationQuestion) reads the
// two header timestamps; contracts/facets/ConditionManagerFacet.sol accepted the type.

const { expect } = require("chai");
const sc = require("../utils/syntheticChain.js");
const { QuestionType, encodeMiningDuration } = require("../utils/oracleAdapterUtils.js");
const {
  isolateChainState,
  snapshotFixture,
  deployOracleAuditDiamond,
  initSyntheticOracle,
  createQuestion,
  createThreshold,
  createDuration,
  payouts,
  submitEach,
} = require("../utils/oracleAuditFixture.js");

const SPACING = sc.TARGET_SPACING; // 600 s
const START_OFFSET = 10; // question start = tip + 10, as in ORC-003
const N = 12; // a window longer than the median window, so the start is outside it
const BUCKETS = [5400, 9000]; // [<90 min) [90–150 min) [≥150 min); a natural 12-block window is 120 min

const load = snapshotFixture(async () => {
  const ctx = await deployOracleAuditDiamond();
  const init = await initSyntheticOracle(ctx, { fresh: true });
  const tip = init[init.length - 1];
  return { ...ctx, init, tip, start: tip.blockNumber + START_OFFSET };
});

/**
 * Headers tip+1 .. settlement for a window of N blocks from ctx.start, natural except the end block,
 * whose timestamp `endTimestamp(mtp, naturalTs)` returns.
 */
function chainWithEnd(ctx, endTimestamp) {
  const pre = sc.extendChain(ctx.tip, START_OFFSET - 1 + N, { tag: "doe23" }); // tip+1 .. end-1
  const mtp = sc.honestMtp([...ctx.init, ...pre]);
  const naturalTs = pre[pre.length - 1].timestamp + SPACING;
  const end = sc.nextHeader(pre[pre.length - 1], { timestamp: endTimestamp(mtp, naturalTs), tag: "doe23-end" });
  const resume = Math.max(end.timestamp, naturalTs);
  const after = sc.extendChain(end, sc.SETTLEMENT_DELAY, { tag: "doe23", timestampAt: (i) => resume + i * SPACING });
  return { headers: [...pre, end, ...after], start: pre[START_OFFSET - 1], end, mtp };
}

describe("CertiK DOE-23 (MEDIUM) — MiningDuration markets are no longer created", function () {
  this.timeout(300_000);
  isolateChainState();

  it("ATTACK BLOCKED — createConditionWithMetadata refuses MiningDuration for short and long windows; nothing is registered", async function () {
    const ctx = await load();
    for (const n of [1, 5, 6, N, 144, 2016]) {
      const buckets = [n * 300, n * 900];
      await expect(
        createQuestion(ctx, QuestionType.MiningDuration, encodeMiningDuration(ctx.start, n, buckets), buckets.length + 1)
      ).to.be.revertedWith("OracleAdapter_QuestionTypeDisabled()");
      expect((await ctx.oracleAdapter.getDurationQuestionsAtBlock(ctx.start + n + sc.SETTLEMENT_DELAY)).length).to.equal(0);
    }
    expect(await ctx.oracleAdapter.getTotalQuestionsCreated()).to.equal(0);
  });

  it("CONTROL — difficulty markets are still created on the same oracle", async function () {
    const ctx = await load();
    const target = (Math.floor(ctx.tip.blockNumber / 2016) + 2) * 2016;
    await createThreshold(ctx, 1, target);
    expect((await ctx.oracleAdapter.getThresholdQuestionsAtBlock(target + sc.SETTLEMENT_DELAY)).length).to.equal(1);
  });

  describe(`why: on a ${N}-block market created before the change, the end block's miner picks the bucket`, function () {
    it("CONTROL — natural timestamps: a 120-minute window resolves to the middle bucket", async function () {
      const ctx = await load();
      const { headers, start, end } = chainWithEnd(ctx, (_mtp, naturalTs) => naturalTs);
      const { conditionId } = await createDuration(ctx, start.blockNumber, N, BUCKETS);
      expect(end.timestamp - start.timestamp).to.equal(N * SPACING);
      await submitEach(ctx, headers);
      expect(await payouts(ctx, conditionId)).to.deep.equal([0, 1, 0]);
    });

    it("PRE-FIX — the earliest valid end timestamp (median-time-past + 1) resolves to the lowest bucket", async function () {
      const ctx = await load();
      const { headers, start, end, mtp } = chainWithEnd(ctx, (m) => m + 1);
      const { conditionId } = await createDuration(ctx, start.blockNumber, N, BUCKETS);
      expect(end.timestamp).to.equal(mtp + 1); // valid on Bitcoin: strictly above the median
      expect(end.timestamp - start.timestamp).to.be.lessThan(BUCKETS[0]);
      await submitEach(ctx, headers);
      expect(await payouts(ctx, conditionId)).to.deep.equal([1, 0, 0]);
    });

    it("PRE-FIX — an end timestamp 2 hours ahead (the most Bitcoin nodes accept) resolves to the highest bucket", async function () {
      const ctx = await load();
      const { headers, start, end } = chainWithEnd(ctx, (_mtp, naturalTs) => naturalTs + 2 * 3600);
      const { conditionId } = await createDuration(ctx, start.blockNumber, N, BUCKETS);
      expect(end.timestamp - start.timestamp).to.be.at.least(BUCKETS[1]);
      await submitEach(ctx, headers);
      expect(await payouts(ctx, conditionId)).to.deep.equal([0, 0, 1]);
    });
  });
});
