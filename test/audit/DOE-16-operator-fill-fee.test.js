// CertiK DOE-16 (INFORMATIONAL) — fillOrder and matchOrders charged a buyer's fee differently
// ----------------------------------------------------------------------------
// STATUS: FIXED (SCRUM-492, CertiK round 2) — a fillOrder buyer pays the price and the fee on top,
// as a matchOrders buyer does (SettlementFacet._executeOperatorFill).
//
// matchOrders charges a buyer price × fill plus its fee and pays a seller price × fill less its fee.
// fillOrder charged a seller the same way, but a buyer paid price × fill in all: the fee came out of
// the operator's proceeds, so the same signed order cost its maker a different amount by route.
// fillOrder has no caller in the backend today (it settles through matchOrders only).

const { expect } = require("chai");
const { ethers } = require("hardhat");
const { setupAuditFixture, UNIT } = require("../utils/auditFixture.js");

const AMOUNT = UNIT.mul(100); // 100 positions
const PRICE = UNIT.mul(60).div(100); // 0.60 each
const COLLATERAL = AMOUNT.mul(PRICE).div(UNIT); // 60 collateral
const FEE = COLLATERAL.mul(2).div(100); // 2 %, under the fixture's 5 % ceiling

describe("CertiK DOE-16 (INFORMATIONAL) — a buyer's fee is charged the same way on both routes", function () {
  let ctx, token, positionA, salt;

  beforeEach(async function () {
    ctx = await setupAuditFixture();
    token = ctx.contracts.collateral;
    positionA = ctx.market.positionIdA;
    salt = 1600;
    // The operator holds positions to sell into fillOrder.
    const { seller, operator } = ctx.signers;
    await ctx.contracts.erc1155Facet.connect(seller).safeTransferFrom(seller.address, operator.address, positionA, AMOUNT.mul(2), "0x");
  });

  async function signed(signer, side) {
    const order = ctx.helpers.makeOrder(signer.address, positionA, side, AMOUNT, PRICE, { salt: salt++ });
    return { order, sig: await ctx.helpers.signOrder(signer, order) };
  }

  /** Balance changes of `accounts` and of the fee bank across `send`. */
  async function deltas(accounts, send) {
    const before = await Promise.all(accounts.map((a) => token.balanceOf(a.address)));
    const bankBefore = await ctx.contracts.adminConfig.getAccruedFees(token.address);
    await (await send()).wait();
    const after = await Promise.all(accounts.map((a) => token.balanceOf(a.address)));
    const bank = (await ctx.contracts.adminConfig.getAccruedFees(token.address)).sub(bankBefore);
    return { changes: after.map((x, i) => x.sub(before[i])), bank };
  }

  it("FIX VERIFIED — fillOrder buy: the buyer pays price × fill plus the fee and the operator receives price × fill [pre-fix: the buyer paid price × fill and the operator received it less the fee]", async function () {
    const { buyer, operator } = ctx.signers;
    const buy = await signed(buyer, 0);
    const { changes, bank } = await deltas([buyer, operator], () =>
      ctx.contracts.settlement.connect(operator).fillOrder(buy.order, buy.sig, 0, AMOUNT, FEE)
    );
    expect(changes[0]).to.equal(COLLATERAL.add(FEE).mul(-1));
    expect(changes[1]).to.equal(COLLATERAL);
    expect(bank).to.equal(FEE);
  });

  it("the same buy costs the buyer the same through matchOrders", async function () {
    const { buyer, seller, operator } = ctx.signers;
    const [buy, sell] = [await signed(buyer, 0), await signed(seller, 1)];
    const { changes, bank } = await deltas([buyer, seller], () =>
      ctx.contracts.settlement.connect(operator).matchOrders(buy.order, buy.sig, 0, [sell.order], [sell.sig], [0], AMOUNT, [AMOUNT], [FEE], [0])
    );
    expect(changes[0]).to.equal(COLLATERAL.add(FEE).mul(-1));
    expect(changes[1]).to.equal(COLLATERAL);
    expect(bank).to.equal(FEE);
  });

  it("CONTROL — fillOrder sell is unchanged: the seller receives price × fill less the fee, and the operator pays price × fill", async function () {
    const { seller, operator } = ctx.signers;
    const sell = await signed(seller, 1);
    const { changes, bank } = await deltas([seller, operator], () =>
      ctx.contracts.settlement.connect(operator).fillOrder(sell.order, sell.sig, 0, AMOUNT, FEE)
    );
    expect(changes[0]).to.equal(COLLATERAL.sub(FEE));
    expect(changes[1]).to.equal(COLLATERAL.mul(-1));
    expect(bank).to.equal(FEE);
  });

  it("CONTROL — the fee ceiling applies to a fillOrder buy as before", async function () {
    const { buyer, operator } = ctx.signers;
    const buy = await signed(buyer, 0);
    const tooHigh = COLLATERAL.mul(5).div(100).add(1); // above the 5 % ceiling
    await expect(ctx.contracts.settlement.connect(operator).fillOrder(buy.order, buy.sig, 0, AMOUNT, tooHigh)).to.be.revertedWith(
      "FeeExceedsMaxRate()"
    );
  });
});
