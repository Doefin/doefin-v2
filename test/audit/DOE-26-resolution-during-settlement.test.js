// CertiK DOE-26 (LOW) — a condition can be resolved in the middle of a settlement
// ----------------------------------------------------------------------------
// STATUS: FIXED (SCRUM-492, CertiK round 2) — ConditionalTokensFacet.reportPayouts takes the shared
// reentrancy lock, and matchOrders / fillOrder check the condition again after their transfers
// (SettlementFacet._enforceMarketOpen: active, unresolved, before its trading cutoff).
//
// Settlement checks the condition, then transfers positions. A contract recipient's
// onERC1155Received runs during that transfer and can change the condition before settlement
// finishes:
//   (a) CertiK's case: the owner created a condition whose resolver is an outside contract
//       (createCondition), and that contract receives a position. Its callback calls
//       reportPayouts, which took no lock, so it bought at the signed pre-resolution price and
//       resolved the market in the same transaction;
//   (b) the same without any privileged role: header submission is permissionless and takes no
//       lock, so the callback can submit the Bitcoin header that reaches an oracle market's
//       trading cutoff (DOE-13) and still settle;
//   (c) a market-maker contract can cancel its own market (cancelCondition) from the callback.
// The lock blocks (a). Only the second check covers (b) and (c), so both are in place.

const { expect } = require("chai");
const { ethers } = require("hardhat");
const sc = require("../utils/syntheticChain.js");
const { setupAuditFixture, UNIT } = require("../utils/auditFixture.js");
const { getConditionId, getCollectionId, getPositionId } = require("../utils/ctfUtils.js");
const { QuestionType, encodeDifficultyThreshold } = require("../utils/oracleAdapterUtils.js");
const {
  isolateChainState,
  snapshotFixture,
  initSyntheticOracle,
  createThreshold,
  submitEach,
  advanceEvmTimeTo,
} = require("../utils/oracleAuditFixture.js");

const AMOUNT = UNIT.mul(10);
const PRICE = UNIT.div(2);
const ROOT = ethers.constants.HashZero;
const PERIOD = 2016;
const DECIDING = 401 * PERIOD - 1; // last block of the period before 808416
const SEED_START = DECIDING - 60; // the seeded tip is 44 blocks before the deciding block

const load = snapshotFixture(async () => {
  const base = await setupAuditFixture();
  const at = (name) => ethers.getContractAt(name, base.diamondAddress);
  const wallet = await (await ethers.getContractFactory("CallbackWallet")).deploy();
  const { collateral } = base.contracts;
  await collateral.mint(wallet.address, UNIT.mul(1000));
  await wallet.execute(collateral.address, collateral.interface.encodeFunctionData("approve", [base.diamondAddress, ethers.constants.MaxUint256]));
  return {
    ...base,
    wallet,
    oracle: await at("IDoefinBlockHeaderOracle"),
    oracleAdapter: await at("OracleAdapterFacet"),
    conditionManager: base.contracts.conditionMgr,
    ctf: base.contracts.conditionalTokens,
    signers: { ...base.signers, marketMaker: base.signers.owner },
  };
});

/** Split full sets of `conditionId`: A to the seller and the operator, B to buyerB. Returns [A, B]. */
async function seedMarket(ctx, conditionId) {
  const { collateral, conditionalTokens, erc1155Facet } = ctx.contracts;
  const { owner, seller, operator, buyerB } = ctx.signers;
  await conditionalTokens.connect(owner).splitPosition(collateral.address, ROOT, conditionId, [1, 2], UNIT.mul(1000));
  const [a, b] = await Promise.all(
    [1, 2].map(async (indexSet) => getPositionId(collateral.address, await getCollectionId(ROOT, conditionId, indexSet, ethers.provider)))
  );
  await erc1155Facet.connect(owner).safeTransferFrom(owner.address, seller.address, a, UNIT.mul(500), "0x");
  await erc1155Facet.connect(owner).safeTransferFrom(owner.address, operator.address, a, UNIT.mul(500), "0x");
  await erc1155Facet.connect(owner).safeTransferFrom(owner.address, buyerB.address, b, UNIT.mul(1000), "0x");
  return [a, b];
}

let salt = 2600;

/** The wallet buys `position`: from the seller through matchOrders, or from the operator through fillOrder. */
async function walletBuys(ctx, position) {
  const { settlement } = ctx.contracts;
  const { operator, seller, attacker } = ctx.signers;
  const { makeOrder, signOrder } = ctx.helpers;
  // The wallet's orders are EIP-1271 (type 1): `attacker` signs, the wallet approves the signature.
  const buy = makeOrder(ctx.wallet.address, position, 0, AMOUNT, PRICE, { salt: salt++, signer: attacker.address });
  const buySig = await signOrder(attacker, buy);
  const sell = makeOrder(seller.address, position, 1, AMOUNT, PRICE, { salt: salt++ });
  const sellSig = await signOrder(seller, sell);
  return {
    matchOrders: () => settlement.connect(operator).matchOrders(sell, sellSig, 0, [buy], [buySig], [1], AMOUNT, [AMOUNT], [0], [0]),
    fillOrder: () => settlement.connect(operator).fillOrder(buy, buySig, 1, AMOUNT, 0),
  };
}

const numerators = async (ctx, conditionId) => (await ctx.ctf.getPayoutNumerators(conditionId)).map((n) => n.toNumber());

describe("CertiK DOE-26 (LOW) — a condition cannot change in the middle of a settlement", function () {
  this.timeout(300_000);
  isolateChainState();

  describe("(a) an outside resolver reports payouts from its settlement callback", function () {
    async function legacyMarket(ctx) {
      const questionId = ethers.utils.id(`doe26-legacy-${salt++}`);
      await ctx.contracts.conditionMgr.connect(ctx.signers.owner).createCondition(ctx.wallet.address, questionId, 2, "ipfs://doe26");
      const conditionId = getConditionId(ctx.wallet.address, questionId, 2);
      const [a] = await seedMarket(ctx, conditionId);
      const report = ctx.ctf.interface.encodeFunctionData("reportPayouts", [questionId, [1, 0]]);
      return { conditionId, a, report };
    }

    for (const path of ["matchOrders", "fillOrder"]) {
      it(`ATTACK BLOCKED — ${path}: the callback's reportPayouts reverts ReentrantCall and the whole settlement reverts [pre-fix: it bought at the signed price and resolved the market in the same transaction]`, async function () {
        const ctx = await load();
        const { conditionId, a, report } = await legacyMarket(ctx);
        const trades = await walletBuys(ctx, a);
        await ctx.wallet.setCallback(ctx.diamondAddress, report, false);
        await expect(trades[path]()).to.be.revertedWith("ReentrantCall()");
        expect(await numerators(ctx, conditionId)).to.deep.equal([0, 0]);
        expect(await ctx.contracts.erc1155Facet.balanceOf(ctx.wallet.address, a)).to.equal(0);
      });
    }

    it("the lock holds when the callback ignores the failure: the trade settles on an unresolved market, and the resolver reports afterwards", async function () {
      const ctx = await load();
      const { conditionId, a, report } = await legacyMarket(ctx);
      const trades = await walletBuys(ctx, a);
      await ctx.wallet.setCallback(ctx.diamondAddress, report, true);
      await (await trades.matchOrders()).wait();
      expect(await ctx.wallet.callbackSucceeded()).to.equal(false);
      expect(await numerators(ctx, conditionId)).to.deep.equal([0, 0]);
      expect(await ctx.contracts.erc1155Facet.balanceOf(ctx.wallet.address, a)).to.equal(AMOUNT);

      await (await ctx.wallet.execute(ctx.diamondAddress, report)).wait(); // outside settlement: no lock held
      expect(await numerators(ctx, conditionId)).to.deep.equal([1, 0]);
    });
  });

  describe("(b) anyone submits the header that reaches the trading cutoff from a settlement callback", function () {
    async function marketAtCutoffMinusOne(ctx) {
      const init = await initSyntheticOracle(ctx, { startHeight: SEED_START });
      const tip = init[init.length - 1];
      const { conditionId } = await createThreshold(ctx, 1, DECIDING + 1 + 5);
      expect(await ctx.oracleAdapter.getTradingCutoffBlock(conditionId)).to.equal(DECIDING);
      const [a] = await seedMarket(ctx, conditionId);
      const chain = sc.extendChain(tip, DECIDING - tip.blockNumber, { tag: "doe26" }); // tip+1 .. DECIDING
      await submitEach(ctx, chain.slice(0, -1));
      const deciding = chain[chain.length - 1];
      await advanceEvmTimeTo(deciding.timestamp);
      const submit = ctx.oracle.interface.encodeFunctionData("submitNextBlock", [sc.toContract(deciding)]);
      return { conditionId, a, submit };
    }

    it("CONTROL — one block before the cutoff the trade settles", async function () {
      const ctx = await load();
      const { a } = await marketAtCutoffMinusOne(ctx);
      const trades = await walletBuys(ctx, a);
      await (await trades.matchOrders()).wait();
      expect(await ctx.contracts.erc1155Facet.balanceOf(ctx.wallet.address, a)).to.equal(AMOUNT);
    });

    for (const path of ["matchOrders", "fillOrder"]) {
      it(`ATTACK BLOCKED — ${path}: the callback submits the deciding header; the second check reverts TradingCutoffReached [pre-fix: the trade settled with the deciding block on chain]`, async function () {
        const ctx = await load();
        const { conditionId, a, submit } = await marketAtCutoffMinusOne(ctx);
        const trades = await walletBuys(ctx, a);
        await ctx.wallet.setCallback(ctx.diamondAddress, submit, false);
        await expect(trades[path]()).to.be.revertedWith(`TradingCutoffReached("${conditionId}", ${DECIDING})`);
        expect(await ctx.oracle.getCurrentBlockHeight()).to.equal(DECIDING - 1); // the submission reverted with it
      });
    }
  });

  describe("(c) a market-maker contract cancels its own market from a settlement callback", function () {
    it("ATTACK BLOCKED — matchOrders: the second check reverts ConditionNotActive [pre-fix: the trade settled on a cancelled market]", async function () {
      const ctx = await load();
      const { accessControl, conditionMgr } = ctx.contracts;
      await accessControl.connect(ctx.signers.owner).addMarketMaker(ctx.wallet.address);
      const create = conditionMgr.interface.encodeFunctionData("createConditionWithMetadata", [
        QuestionType.DifficultyThreshold, encodeDifficultyThreshold(1, 2 * PERIOD), 2, "ipfs://doe26-mm", ethers.utils.id("doe26-mm"),
      ]);
      const [conditionId] = ethers.utils.defaultAbiCoder.decode(["bytes32", "bytes32"], await ctx.wallet.callStatic.execute(ctx.diamondAddress, create));
      await (await ctx.wallet.execute(ctx.diamondAddress, create)).wait();
      const [a] = await seedMarket(ctx, conditionId);

      const trades = await walletBuys(ctx, a);
      await ctx.wallet.setCallback(ctx.diamondAddress, conditionMgr.interface.encodeFunctionData("cancelCondition", [conditionId]), false);
      await expect(trades.matchOrders()).to.be.revertedWith("ConditionNotActive()");
      expect((await conditionMgr.getCondition(conditionId)).active).to.equal(true);
    });
  });
});
