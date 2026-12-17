// CertiK DOE-05 (LOW) — missing pre-seed timestamps weaken the median-time-past check
// ----------------------------------------------------------------------------
// STATUS: FIXED (SCRUM-492) — `_medianTimePast` reverts
// `BlockHeaderOracle_MissingAncestorTimestamp` unless all 11 ancestor timestamps are recorded.
//
// Failure scenario (pre-fix)
//
//   The seed records 17 timestamps. A replay that replaces one of the first 11 seeded blocks looks
//   up ancestors from before the seed, each of which read as zero. With six or more zeros the median
//   was zero, so any timestamp passed, including one below Bitcoin's real median-time-past.

const { expect } = require("chai");
const sc = require("../utils/syntheticChain.js");
const {
  isolateChainState,
  snapshotFixture,
  deployOracleAuditDiamond,
  initSyntheticOracle,
  submitEach,
  submitBatch,
} = require("../utils/oracleAuditFixture.js");

const load = snapshotFixture(async () => {
  const ctx = await deployOracleAuditDiamond();
  ctx.seed = await initSyntheticOracle(ctx);
  return ctx;
});

/** A heavier branch that replaces the `n`-th seeded block (1-based) and everything after it. */
function replaceFrom(seed, n, firstTimestamp) {
  const parent = seed[n - 2];
  const count = seed.length - (n - 1) + 1;
  return sc.extendChain(parent, count, {
    tag: `branch-${n}`,
    timestampAt: (i, prev) => (i === 1 && firstTimestamp !== undefined ? firstTimestamp : Number(prev.timestamp) + sc.TARGET_SPACING + 1),
  });
}

describe("CertiK DOE-05 (LOW) — median-time-past before the seed", function () {
  this.timeout(300_000);
  isolateChainState();

  it("FIX VERIFIED — a backdated replacement of the 2nd seeded block is refused (pre-fix: accepted)", async function () {
    const ctx = await load();
    // A day before its own parent: no honest median of the 11 blocks before it can be this low.
    const branch = replaceFrom(ctx.seed, 2, Number(ctx.seed[0].timestamp) - 86400);
    await expect(submitBatch(ctx, branch)).to.be.revertedWith(
      `BlockHeaderOracle_MissingAncestorTimestamp(${ctx.seed[0].blockNumber - 1})`
    );
    expect((await ctx.oracle.getLatestBlockHeader()).blockHash).to.equal(ctx.seed[16].blockHash);
  });

  it("a branch is refused up to the 11th seeded block and accepted from the 12th", async function () {
    for (const n of [2, 6, 11]) {
      const ctx = await load();
      await expect(submitBatch(ctx, replaceFrom(ctx.seed, n)), `block ${n}`).to.be.revertedWith(
        `BlockHeaderOracle_MissingAncestorTimestamp(${ctx.seed[0].blockNumber - 1})`
      );
    }
    for (const n of [12, 17]) {
      const ctx = await load();
      const branch = replaceFrom(ctx.seed, n);
      await submitBatch(ctx, branch);
      expect((await ctx.oracle.getLatestBlockHeader()).blockHash, `block ${n}`).to.equal(branch[branch.length - 1].blockHash);
    }
  });

  it("the 12th block's window is complete: a timestamp equal to its median is refused, one above is accepted", async function () {
    const median = (ctx) => sc.medianOf(ctx.seed.slice(0, 11).map((h) => h.timestamp));
    let ctx = await load();
    await expect(submitBatch(ctx, replaceFrom(ctx.seed, 12, median(ctx)))).to.be.revertedWith("BlockHeaderOracle_InvalidTimestamp()");
    ctx = await load();
    await submitBatch(ctx, replaceFrom(ctx.seed, 12, median(ctx) + 1));
  });

  it("blocks after the seed are unaffected, and so is a 16-deep reorg once 11 more blocks have passed", async function () {
    const ctx = await load();
    const next = sc.extendChain(ctx.seed[16], 11);
    await submitEach(ctx, next);
    // The ring now holds seeded blocks 12..17 and the 11 new ones.
    const chain = [...ctx.seed, ...next];
    const branch = sc.extendChain(chain[11], 17, { tag: "deep" });
    await submitBatch(ctx, branch);
    expect((await ctx.oracle.getLatestBlockHeader()).blockHash).to.equal(branch[16].blockHash);
  });

  it("medianBlockTime reverts before the oracle is seeded, and works right after", async function () {
    const fresh = await deployOracleAuditDiamond();
    // A view call: ethers v5 cannot decode the custom error, so compare the selector.
    const error = await fresh.oracle.medianBlockTime().then(() => null, (e) => e);
    const data = String(error?.data || error?.error?.data || "");
    expect(data.slice(0, 10)).to.equal(ethers.utils.id("BlockHeaderOracle_MissingAncestorTimestamp(uint256)").slice(0, 10));
    const seed = await initSyntheticOracle(fresh);
    expect(await fresh.oracle.medianBlockTime()).to.equal(sc.honestMtp(seed));
  });
});
