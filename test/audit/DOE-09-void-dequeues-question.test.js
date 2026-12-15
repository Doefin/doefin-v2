// CertiK DOE-09 (INFORMATIONAL) — voiding a condition leaves its question queued
// ----------------------------------------------------------------------------
// STATUS: FIXED (SCRUM-492) — `voidCondition` removes the condition's question from its settlement
// queue (`LibOracleAdapter.removeVoidedQuestion`) and counts it as resolved, so
// created == resolved + pending still holds (INV-ORC-4).
//
// Failure scenario (pre-fix)
//
//   A settlement height takes at most 25 questions. A voided market's question kept its place until
//   the oracle reached that height, so voided markets could block new ones and nothing could clear
//   the queue.

const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const sc = require("../utils/syntheticChain.js");
const {
  isolateChainState,
  snapshotFixture,
  deployOracleAuditDiamond,
  initSyntheticOracle,
  createThreshold,
  createRange,
  createDuration,
  payouts,
  submitEach,
} = require("../utils/oracleAuditFixture.js");

const QUESTION_STORAGE_SLOT = "0x3a3056f80c4db3185627dff13072f28d98f972997e7955464eecfbe72f80be00";
const CAP = 25; // LibOracleAdapter.MAX_QUESTIONS_PER_SETTLEMENT_BLOCK
const salt = (i) => ethers.utils.hexZeroPad(ethers.utils.hexlify(i + 1), 32);

const load = snapshotFixture(async () => {
  const ctx = await deployOracleAuditDiamond();
  const seed = await initSyntheticOracle(ctx);
  ctx.tip = seed[seed.length - 1];
  return ctx;
});

async function voidMarket(ctx, conditionId) {
  await (await ctx.conditionManager.connect(ctx.signers.marketMaker).cancelCondition(conditionId)).wait();
  return (await ctx.conditionManager.connect(ctx.signers.owner).voidCondition(conditionId)).wait();
}

const totals = async (ctx) => [
  (await ctx.oracleAdapter.getTotalQuestionsCreated()).toNumber(),
  (await ctx.oracleAdapter.getTotalQuestionsResolved()).toNumber(),
];

describe("CertiK DOE-09 (INFO) — voiding removes the queued question", function () {
  this.timeout(600_000);
  isolateChainState();

  // First difficulty target whose period has not begun, and its queue getter.
  const target = (ctx) => (sc.epochOf(ctx.tip.blockNumber) + 1) * sc.EPOCH_LENGTH;
  const TYPES = {
    threshold: {
      create: (ctx, i) => createThreshold(ctx, 100 + i, target(ctx), { salt: salt(i) }),
      queue: (ctx) => ctx.oracleAdapter.getThresholdQuestionsAtBlock(target(ctx) + sc.SETTLEMENT_DELAY),
    },
    range: {
      create: (ctx, i) => createRange(ctx, target(ctx), [...Array(i + 1).keys()].map((k) => 100 * i + k + 1), { salt: salt(i) }),
      queue: (ctx) => ctx.oracleAdapter.getRangeQuestionsAtBlock(target(ctx) + sc.SETTLEMENT_DELAY),
    },
    duration: {
      create: (ctx, i) => createDuration(ctx, ctx.tip.blockNumber + 2, 2, [...Array(i + 1).keys()].map((k) => 600 * (i + k + 1)), { salt: salt(i) }),
      queue: (ctx) => ctx.oracleAdapter.getDurationQuestionsAtBlock(ctx.tip.blockNumber + 4 + sc.SETTLEMENT_DELAY),
    },
  };

  for (const [name, { create, queue }] of Object.entries(TYPES)) {
    for (const [position, index] of [["first", 0], ["middle", 1], ["last", 2]]) {
      it(`FIX VERIFIED — ${name}: voiding the ${position} of three queued markets removes it and keeps the others intact`, async function () {
        const ctx = await load();
        const ids = [];
        for (let i = 0; i < 3; i++) ids.push((await create(ctx, i)).conditionId);
        const byId = (questions) => Object.fromEntries(questions.map((q) => [q.conditionId, q.toString()]));
        const before = byId(await queue(ctx));

        await voidMarket(ctx, ids[index]);

        delete before[ids[index]];
        expect(byId(await queue(ctx))).to.deep.equal(before); // every field of the other two, unchanged
        expect(await totals(ctx)).to.deep.equal([3, 1]);
      });
    }
  }

  it("FIX VERIFIED — a full settlement height accepts a new market after one of its markets is voided (pre-fix: SettlementBlockFull)", async function () {
    const ctx = await load();
    const ids = [];
    for (let i = 0; i < CAP; i++) ids.push((await TYPES.threshold.create(ctx, i)).conditionId);
    const height = target(ctx) + sc.SETTLEMENT_DELAY;
    // `createQuestion` simulates first, so the custom error arrives decoded on the exception.
    const full = await TYPES.threshold.create(ctx, CAP).then(() => null, (e) => e);
    expect([full?.errorName, full?.errorArgs?.[0].toNumber()]).to.deep.equal(["OracleAdapter_SettlementBlockFull", height]);

    const receipt = await voidMarket(ctx, ids[0]);
    expect(receipt.gasUsed.toNumber()).to.be.lessThan(400_000);
    await TYPES.threshold.create(ctx, CAP);
    expect(await totals(ctx)).to.deep.equal([CAP + 1, 1]);
  });

  it("the remaining markets of the height still resolve, and the voided one keeps its void payouts", async function () {
    const ctx = await load();
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push((await TYPES.duration.create(ctx, i)).conditionId);
    await voidMarket(ctx, ids[1]);
    await submitEach(ctx, sc.extendChain(ctx.tip, 4 + sc.SETTLEMENT_DELAY));
    expect(new Set(await payouts(ctx, ids[1]))).to.deep.equal(new Set([1]));
    for (const id of [ids[0], ids[2]]) expect((await payouts(ctx, id)).reduce((a, b) => a + b)).to.equal(1);
    expect(await totals(ctx)).to.deep.equal([3, 3]);
  });

  it("a question created before records existed stays queued on void and is skipped at settlement", async function () {
    const ctx = await load();
    const { conditionId } = await TYPES.duration.create(ctx, 0);
    const slot = ethers.utils.keccak256(ethers.utils.defaultAbiCoder.encode(["bytes32", "bytes32"], [conditionId, QUESTION_STORAGE_SLOT]));
    await network.provider.send("hardhat_setStorageAt", [ctx.diamondAddress, slot, ethers.constants.HashZero]);

    await voidMarket(ctx, conditionId);
    expect(await TYPES.duration.queue(ctx)).to.have.lengthOf(1);
    expect(await totals(ctx)).to.deep.equal([1, 0]);

    await submitEach(ctx, sc.extendChain(ctx.tip, 4 + sc.SETTLEMENT_DELAY));
    expect(await TYPES.duration.queue(ctx)).to.have.lengthOf(0);
    expect(await payouts(ctx, conditionId)).to.deep.equal([1, 1]);
    expect(await totals(ctx)).to.deep.equal([1, 1]);
  });
});
