// CertiK DOE-13 (MEDIUM) — a market keeps settling orders after its outcome is public
// ----------------------------------------------------------------------------
// STATUS: FIXED (SCRUM-492) — every oracle question records the Bitcoin height that decides its
// outcome, and `SettlementFacet._validateOrder` refuses the condition's orders once the oracle has
// reached it (`LibOracleAdapter.enforceTradingOpen`, `TradingCutoffReached`).
//
// Failure scenario (pre-fix)
//
//   Settlement only stopped when the payout was written: SETTLEMENT_DELAY blocks after the target
//   (difficulty) or the end block (duration). A period's difficulty is fixed by the last block of
//   the period before it, so a difficulty market could trade on a known result for up to 2016 + 6
//   blocks.
//
// Policy
//   - difficulty threshold / range: last block before the target's 2016-block period
//   - mining duration:              startBlockHeight + blockCount
//   - no question record:           no on-chain cutoff (external resolver, or created before the fix)

const path = require("path");
const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const sc = require("../utils/syntheticChain.js");
const { setupAuditFixture, UNIT } = require("../utils/auditFixture.js");
const { addLegacyMarketCreators } = require("../utils/legacyMarkets.js");
const { getCollectionId, getPositionId } = require("../utils/ctfUtils.js");
const {
  isolateChainState,
  snapshotFixture,
  createLegacyThreshold, // no 36-block lead (DOE-27): these headers start too close to the boundary
  createLegacyRange,
  createDuration,
  payouts,
  initSyntheticOracle,
  submitEach,
  loadRealHeaders,
  recordRealPeriodStart,
} = require("../utils/oracleAuditFixture.js");

const REAL = loadRealHeaders(path.join(__dirname, "../data/orc001_real_pow_2010/blocks-42312-42350.json"));
const BOUNDARY = 42336; // first block of a difficulty period
const QUESTION_STORAGE_SLOT = "0x3a3056f80c4db3185627dff13072f28d98f972997e7955464eecfbe72f80be00";
const AMOUNT = UNIT.mul(10);
const PRICE = UNIT.div(2);

/** The settlement fixture's Diamond, with the handles the oracle helpers expect. */
async function deploy() {
  const base = await setupAuditFixture();
  const at = (name) => ethers.getContractAt(name, base.diamondAddress);
  return {
    ...base,
    oracle: await at("IDoefinBlockHeaderOracle"),
    oracleAdapter: await at("OracleAdapterFacet"),
    conditionManager: base.contracts.conditionMgr,
    ctf: base.contracts.conditionalTokens,
    // DOE-23: mining-duration markets come from the legacy creator (createDuration).
    legacyWriter: await addLegacyMarketCreators(base.diamondAddress, base.signers.owner),
    signers: { ...base.signers, marketMaker: base.signers.owner },
  };
}

const loadReal = snapshotFixture(async () => {
  const ctx = await deploy();
  await (await ctx.oracle.initializeBlockHeaderOracle(REAL.headers(42312, 42328), 42312)).wait();
  await recordRealPeriodStart(ctx, BOUNDARY);
  return ctx;
});

const loadSynthetic = snapshotFixture(async () => {
  const ctx = await deploy();
  ctx.init = await initSyntheticOracle(ctx);
  return ctx;
});

/** Split full sets of `conditionId`: outcome A to the seller, outcome B to buyerB. Returns both position ids. */
async function seedMarket(ctx, conditionId) {
  const { collateral, conditionalTokens, erc1155Facet } = ctx.contracts;
  const { owner, seller, buyerB } = ctx.signers;
  await conditionalTokens.connect(owner).splitPosition(collateral.address, ethers.constants.HashZero, conditionId, [1, 2], UNIT.mul(1000));
  const ids = [];
  for (const [indexSet, holder] of [[1, seller], [2, buyerB]]) {
    const collection = await getCollectionId(ethers.constants.HashZero, conditionId, indexSet, ethers.provider);
    const id = getPositionId(collateral.address, collection);
    await erc1155Facet.connect(owner).safeTransferFrom(owner.address, holder.address, id, UNIT.mul(1000), "0x");
    ids.push(id);
  }
  return ids;
}

let salt = 1000;

/** Settle fresh signed orders on every path; each entry is a function that sends the transaction. */
async function settlements(ctx, [positionA, positionB]) {
  const { settlement } = ctx.contracts;
  const { operator, buyer, seller, buyerB } = ctx.signers;
  const { makeOrder, signOrder } = ctx.helpers;
  const order = async (signer, position, side) => {
    const o = makeOrder(signer.address, position, side, AMOUNT, PRICE, { salt: salt++ });
    return { o, sig: await signOrder(signer, o) };
  };
  const match = (taker, maker) => () =>
    settlement.connect(operator).matchOrders(taker.o, taker.sig, 0, [maker.o], [maker.sig], [0], AMOUNT, [AMOUNT], [0], [0]);
  const [buyA, buyB, sellA, sellB] = [
    await order(buyer, positionA, 0),
    await order(buyerB, positionB, 0),
    await order(seller, positionA, 1),
    await order(buyerB, positionB, 1),
  ];
  const [buyA2, sellA2] = [await order(buyer, positionA, 0), await order(seller, positionA, 1)];
  const fill = await order(seller, positionA, 1);
  return {
    complementary: match(buyA2, sellA2),
    mint: match(buyA, buyB),
    merge: match(sellA, sellB),
    fillOrder: () => settlement.connect(operator).fillOrder(fill.o, fill.sig, 0, AMOUNT, 0),
  };
}

async function expectTradingOpen(ctx, ids) {
  for (const [name, send] of Object.entries(await settlements(ctx, ids))) {
    const receipt = await (await send()).wait();
    expect(receipt.status, name).to.equal(1);
  }
}

async function expectRefused(ctx, ids, error) {
  for (const send of Object.values(await settlements(ctx, ids))) {
    await expect(send()).to.be.revertedWith(error);
  }
}

const cutoffError = (conditionId, block) => `TradingCutoffReached("${conditionId}", ${block})`;

describe("CertiK DOE-13 (MEDIUM) — trading after the outcome is public", function () {
  this.timeout(600_000);
  isolateChainState();

  describe("difficulty markets (real headers around the retarget at 42336)", function () {
    for (const [name, create] of [
      ["threshold", (ctx, target) => createLegacyThreshold(ctx, 3, target)],
      ["range", (ctx, target) => createLegacyRange(ctx, target, [4])],
    ]) {
      it(`${name} — settles until 42334, refused from 42335 although the target is 42340`, async function () {
        const ctx = await loadReal();
        const { conditionId } = await create(ctx, BOUNDARY + 4);
        const ids = await seedMarket(ctx, conditionId);
        expect(await ctx.oracleAdapter.getTradingCutoffBlock(conditionId)).to.equal(BOUNDARY - 1);

        await submitEach(ctx, REAL.headers(42329, BOUNDARY - 2));
        await expectTradingOpen(ctx, ids);

        // 42335 fixes the next period's difficulty. The payout is written at 42346.
        await submitEach(ctx, REAL.headers(BOUNDARY - 1, BOUNDARY - 1));
        await expectRefused(ctx, ids, cutoffError(conditionId, BOUNDARY - 1));

        await submitEach(ctx, REAL.headers(BOUNDARY, BOUNDARY + 9));
        expect(await payouts(ctx, conditionId)).to.deep.equal([0, 0]);
        await expectRefused(ctx, ids, cutoffError(conditionId, BOUNDARY - 1));

        await submitEach(ctx, REAL.headers(BOUNDARY + 10, BOUNDARY + 10));
        expect(await payouts(ctx, conditionId)).to.not.deep.equal([0, 0]);
        await expectRefused(ctx, ids, "ConditionAlreadyResolved()");
      });
    }

    it("the cutoff is the same for every target of a period, and moves with the period", async function () {
      const ctx = await loadReal();
      for (const [target, cutoff] of [
        [BOUNDARY, BOUNDARY - 1],
        [BOUNDARY + 1, BOUNDARY - 1],
        [BOUNDARY + 2015, BOUNDARY - 1],
        [BOUNDARY + 2016, BOUNDARY + 2015],
      ]) {
        const { conditionId } = await createLegacyThreshold(ctx, 3, target);
        expect(await ctx.oracleAdapter.getTradingCutoffBlock(conditionId), `target ${target}`).to.equal(cutoff);
      }
    });

    it("split, merge and redemption stay available after the cutoff", async function () {
      const ctx = await loadReal();
      const { collateral, conditionalTokens } = ctx.contracts;
      const { seller, buyerB } = ctx.signers;
      const { conditionId } = await createLegacyThreshold(ctx, 3, BOUNDARY);
      await seedMarket(ctx, conditionId);
      await submitEach(ctx, REAL.headers(42329, BOUNDARY - 1));

      const args = [collateral.address, ethers.constants.HashZero, conditionId, [1, 2], UNIT];
      await conditionalTokens.connect(seller).splitPosition(...args);
      await conditionalTokens.connect(seller).mergePositions(...args);

      await submitEach(ctx, REAL.headers(BOUNDARY, BOUNDARY + 6));
      expect(await payouts(ctx, conditionId)).to.deep.equal([0, 1]); // difficulty 3.78 > 3
      const before = await collateral.balanceOf(buyerB.address);
      await conditionalTokens.connect(buyerB).redeemPositions(collateral.address, ethers.constants.HashZero, conditionId, [2]);
      expect((await collateral.balanceOf(buyerB.address)).sub(before)).to.equal(UNIT.mul(950)); // less the default 5% resolution fee
    });
  });

  describe("mining-duration markets", function () {
    it("settles until the block before the end block, refused from the end block", async function () {
      const ctx = await loadSynthetic();
      const tip = ctx.init[ctx.init.length - 1];
      const start = tip.blockNumber + 2;
      const end = start + 3;
      const { conditionId } = await createDuration(ctx, start, 3, [1800]);
      const ids = await seedMarket(ctx, conditionId);
      expect(await ctx.oracleAdapter.getTradingCutoffBlock(conditionId)).to.equal(end);

      const chain = sc.extendChain(tip, end + sc.SETTLEMENT_DELAY - tip.blockNumber);
      const upTo = (from, to) => chain.filter((h) => h.blockNumber >= from && h.blockNumber <= to);

      await submitEach(ctx, upTo(0, end - 1));
      await expectTradingOpen(ctx, ids);

      await submitEach(ctx, upTo(end, end));
      await expectRefused(ctx, ids, cutoffError(conditionId, end));

      await submitEach(ctx, upTo(end + 1, end + sc.SETTLEMENT_DELAY));
      await expectRefused(ctx, ids, "ConditionAlreadyResolved()");
    });
  });

  describe("markets without an on-chain cutoff", function () {
    it("a condition with an external resolver has none and keeps settling", async function () {
      const ctx = await loadSynthetic();
      const { conditionId, positionIdA, positionIdB } = ctx.market;
      expect(await ctx.oracleAdapter.getTradingCutoffBlock(conditionId)).to.equal(0);
      await expectTradingOpen(ctx, [positionIdA, positionIdB]);
    });

    it("a market created before the fix has no record and behaves as before", async function () {
      const ctx = await loadReal();
      const { conditionId } = await createLegacyThreshold(ctx, 3, BOUNDARY + 4);
      const ids = await seedMarket(ctx, conditionId);
      const record = ethers.utils.keccak256(ethers.utils.defaultAbiCoder.encode(["bytes32", "bytes32"], [conditionId, QUESTION_STORAGE_SLOT]));
      expect(await ethers.provider.getStorageAt(ctx.diamondAddress, record)).to.not.equal(ethers.constants.HashZero);
      await network.provider.send("hardhat_setStorageAt", [ctx.diamondAddress, record, ethers.constants.HashZero]);

      await submitEach(ctx, REAL.headers(42329, BOUNDARY - 1));
      expect(await ctx.oracleAdapter.getTradingCutoffBlock(conditionId)).to.equal(0);
      await expectTradingOpen(ctx, ids);
    });
  });
});
