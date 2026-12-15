// AUDIT · DOE-06 (LOW) — nested conversions skipped the resolution fee
// ----------------------------------------------------------------------------
// CertiK DOE-06: redeeming or merging a resolved condition into a parent position minted the gross
// amount with no fee, so a winner could leave through a second condition without paying.
//
// FIX (SCRUM-492): the fee is taken at conversion in units of the parent position and booked in
// `accruedPositionFees`. It becomes collateral only when the parent resolves (collectPositionFees).
// Booking it as collateral at conversion would count the same backing twice: the last test drains
// every holder and the fee bank to show that nothing is owed beyond what the Diamond holds.

const { expect } = require("chai");
const { ethers } = require("hardhat");
const { setupAuditFixture } = require("../utils/auditFixture.js");
const { getConditionId } = require("../utils/ctfUtils.js");

const ROOT = ethers.constants.HashZero;
const BPS = 200;
const AMOUNT = ethers.utils.parseUnits("1000", 6);
const FEE = AMOUNT.mul(BPS).div(10_000);
const NET = AMOUNT.sub(FEE);
let counter = 0;

// Collection ids are alt_bn128 points (x, with bit 254 as the parity of y), so anyone can compute a
// parent that makes a chosen condition lead to a chosen collection: parent = target - outcome.
const FIELD = 21888242871839275222246405745257275088696311157297823662689037894645226208583n;
const mod = (a) => ((a % FIELD) + FIELD) % FIELD;
function pow(base, e) {
  let r = 1n;
  for (let b = mod(base); e > 0n; e >>= 1n, b = mod(b * b)) if (e & 1n) r = mod(r * b);
  return r;
}
function decodePoint(id) {
  const odd = (BigInt(id) >> 254n) & 1n;
  const x = BigInt(id) & ((1n << 254n) - 1n);
  const y = pow(x ** 3n + 3n, (FIELD + 1n) / 4n);
  return [x, (y & 1n) === odd ? y : FIELD - y];
}
function parentLeadingTo(target, outcome) {
  const [x1, y1] = decodePoint(target);
  const [x2, negY2] = decodePoint(outcome);
  const y2 = FIELD - negY2;
  const m = mod((y2 - y1) * pow(mod(x2 - x1), FIELD - 2n));
  const x = mod(m * m - x1 - x2);
  const y = mod(m * (x1 - x) - y1);
  return ethers.utils.hexZeroPad(ethers.utils.hexlify(x | ((y & 1n) << 254n)), 32);
}

async function makeHelpers(ctx) {
  const { owner } = ctx.signers;
  const { conditionalTokens: ct, conditionMgr, collateral, erc1155Facet, adminConfig } = ctx.contracts;
  const erc1155 = erc1155Facet || (await ethers.getContractAt("ERC1155Facet", ctx.diamondAddress));
  const token = collateral.address;
  return {
    ct, collateral, adminConfig, erc1155, token,
    async condition(slots = 2) {
      const questionId = ethers.utils.formatBytes32String(`doe06-${counter++}`);
      await conditionMgr.connect(owner).createCondition(owner.address, questionId, slots, "ipfs://doe06");
      return { questionId, slots, id: getConditionId(owner.address, questionId, slots) };
    },
    async setFee(bps) {
      if ((await adminConfig.getFees())[1] !== bps) await adminConfig.connect(owner).setResolutionFeeBps(bps);
    },
    resolve: (c, payouts) => ct.connect(owner).reportPayouts(c.questionId, payouts),
    coll: (parent, c, set) => ct.getCollectionId(parent, c.id, set),
    pos: (collection) => ct.getPositionId(token, collection),
    bal: (who, id) => erc1155.balanceOf(who.address, id),
    bank: () => adminConfig.getAccruedFees(token),
  };
}

describe("AUDIT · DOE-06 — the resolution fee on nested conversions", function () {
  let ctx, h;

  beforeEach(async function () {
    ctx = await setupAuditFixture();
    h = await makeHelpers(ctx);
    await h.setFee(BPS);
  });

  /** `user` holds AMOUNT of the winning outcome of `won`, split through the open condition `open`. */
  async function winnerSplitThrough(user) {
    const won = await h.condition();
    const open = await h.condition();
    await h.ct.connect(user).splitPosition(h.token, ROOT, won.id, [1, 2], AMOUNT);
    const winner = await h.coll(ROOT, won, 1);
    await h.resolve(won, [1, 0]);
    await h.ct.connect(user).splitPosition(h.token, winner, open.id, [1, 2], AMOUNT);
    const x = await h.coll(ROOT, open, 1);
    const y = await h.coll(ROOT, open, 2);
    return { won, open, winner, x, y, xPos: await h.pos(x), yPos: await h.pos(y) };
  }

  it("the reported route now costs the same as redeeming directly [pre-fix: paid 0]", async function () {
    const { buyer } = ctx.signers;
    const before = await h.collateral.balanceOf(buyer.address);
    const p = await winnerSplitThrough(buyer);

    await expect(h.ct.connect(buyer).redeemPositions(h.token, p.x, p.won.id, [1]))
      .to.emit(h.ct, "PositionFeeAccrued").withArgs(h.token, p.xPos, p.won.id, FEE);
    await h.ct.connect(buyer).redeemPositions(h.token, p.y, p.won.id, [1]);
    expect(await h.bal(buyer, p.xPos)).to.equal(NET);
    expect(await h.bal(buyer, p.yPos)).to.equal(NET);
    expect(await h.ct.getAccruedPositionFees(p.xPos)).to.equal(FEE);
    expect(await h.ct.getAccruedPositionFees(p.yPos)).to.equal(FEE);
    expect(await h.bank()).to.equal(0); // not collateral yet

    await h.ct.connect(buyer).mergePositions(h.token, ROOT, p.open.id, [1, 2], NET);
    expect(before.sub(await h.collateral.balanceOf(buyer.address))).to.equal(FEE);

    await h.resolve(p.open, [0, 1]);
    await h.ct.collectPositionFees(h.token, ROOT, p.open.id, 1); // lost
    await h.ct.collectPositionFees(h.token, ROOT, p.open.id, 2); // won
    expect(await h.bank()).to.equal(FEE);
  });

  it("a nested full-set merge of a resolved condition pays the fee too [pre-fix: paid 0]", async function () {
    const { buyer } = ctx.signers;
    const open = await h.condition();
    const won = await h.condition();
    await h.ct.connect(buyer).splitPosition(h.token, ROOT, open.id, [1, 2], AMOUNT);
    const x = await h.coll(ROOT, open, 1);
    await h.ct.connect(buyer).splitPosition(h.token, x, won.id, [1, 2], AMOUNT);
    await h.resolve(won, [1, 0]);
    await h.ct.connect(buyer).mergePositions(h.token, x, won.id, [1, 2], AMOUNT);
    expect(await h.bal(buyer, await h.pos(x))).to.equal(NET);
    expect(await h.ct.getAccruedPositionFees(await h.pos(x))).to.equal(FEE);
  });

  it("CONTROL — a nested merge before resolution, and a nested redeem of a voided condition, stay free", async function () {
    const { owner, buyer } = ctx.signers;
    const open = await h.condition();
    const inner = await h.condition();
    await h.ct.connect(buyer).splitPosition(h.token, ROOT, open.id, [1, 2], AMOUNT);
    const x = await h.coll(ROOT, open, 1);
    const xPos = await h.pos(x);
    await h.ct.connect(buyer).splitPosition(h.token, x, inner.id, [1, 2], AMOUNT);
    await h.ct.connect(buyer).mergePositions(h.token, x, inner.id, [1, 2], AMOUNT);
    expect(await h.bal(buyer, xPos)).to.equal(AMOUNT);

    await h.ct.connect(buyer).splitPosition(h.token, x, inner.id, [1, 2], AMOUNT);
    await ctx.contracts.conditionMgr.connect(owner).cancelCondition(inner.id);
    await ctx.contracts.conditionMgr.connect(owner).voidCondition(inner.id);
    await h.ct.connect(buyer).redeemPositions(h.token, x, inner.id, [1, 2]);
    expect(await h.bal(buyer, xPos)).to.equal(AMOUNT);
    expect(await h.ct.getAccruedPositionFees(xPos)).to.equal(0);
  });

  it("the other parent outcome wins: its holder is paid in full and the bank can be swept", async function () {
    // The case that breaks if the fee is booked as collateral at conversion.
    const { owner, buyer, seller, feeReceiver } = ctx.signers;
    const outer = await h.condition();
    const inner = await h.condition();
    await h.ct.connect(buyer).splitPosition(h.token, ROOT, outer.id, [1, 2], AMOUNT);
    const p1 = await h.coll(ROOT, outer, 1);
    const p2Pos = await h.pos(await h.coll(ROOT, outer, 2));
    await h.erc1155.connect(buyer).safeTransferFrom(buyer.address, seller.address, p2Pos, AMOUNT, "0x");
    await h.ct.connect(buyer).splitPosition(h.token, p1, inner.id, [1, 2], AMOUNT);
    await h.resolve(inner, [1, 0]);
    await h.ct.connect(buyer).redeemPositions(h.token, p1, inner.id, [1, 2]);
    await h.resolve(outer, [0, 1]);

    const before = await h.collateral.balanceOf(seller.address);
    await h.ct.connect(seller).redeemPositions(h.token, ROOT, outer.id, [2]);
    expect((await h.collateral.balanceOf(seller.address)).sub(before)).to.equal(NET);
    await h.ct.collectPositionFees(h.token, ROOT, outer.id, 1); // booked in the losing side: worth 0
    expect(await h.bank()).to.equal(FEE); // only the root redemption's own fee
    await h.adminConfig.connect(owner).withdrawFees(h.token, ethers.constants.MaxUint256);
    expect(await h.collateral.balanceOf(feeReceiver.address)).to.equal(FEE);
  });

  it("collectPositionFees refuses an unresolved condition, a bad index set and an empty or repeated claim", async function () {
    const { buyer, attacker } = ctx.signers;
    const p = await winnerSplitThrough(buyer);
    await h.ct.connect(buyer).redeemPositions(h.token, p.x, p.won.id, [1]);
    const collect = (c, set) => h.ct.connect(attacker).collectPositionFees(h.token, ROOT, c.id, set);
    await expect(collect(p.open, 1)).to.be.revertedWith("ConditionNotResolved()");
    await h.resolve(p.open, [1, 0]);
    await expect(collect(p.open, 0)).to.be.revertedWith("InvalidIndexSet()");
    await expect(collect(p.open, 3)).to.be.revertedWith("InvalidIndexSet()");
    await expect(collect(p.open, 2)).to.be.revertedWith("ZeroAmount()");
    const attackerBefore = await h.collateral.balanceOf(attacker.address);
    await collect(p.open, 1); // anyone may call; value stays in the bank
    expect(await h.bank()).to.equal(FEE);
    expect(await h.collateral.balanceOf(attacker.address)).to.equal(attackerBefore);
    await expect(collect(p.open, 1)).to.be.revertedWith("ZeroAmount()");
  });

  it("nobody can destroy a booked fee by naming a made-up parent that leads to the same position", async function () {
    const { buyer, attacker } = ctx.signers;
    const p = await winnerSplitThrough(buyer);
    await h.ct.connect(buyer).redeemPositions(h.token, p.x, p.won.id, [1]);
    expect(await h.ct.getAccruedPositionFees(p.xPos)).to.equal(FEE);

    // `won` is resolved and its outcome 2 lost, so this route values the position at 0.
    const fakeParent = parentLeadingTo(p.x, await h.coll(ROOT, p.won, 2));
    expect(await h.coll(fakeParent, p.won, 2)).to.equal(p.x);
    await expect(h.ct.connect(attacker).collectPositionFees(h.token, fakeParent, p.won.id, 2))
      .to.be.revertedWith("NotContractOwner()"); // without the owner check this erased the claim
    expect(await h.ct.getAccruedPositionFees(p.xPos)).to.equal(FEE);

    await h.resolve(p.open, [1, 0]);
    await h.ct.connect(attacker).collectPositionFees(h.token, ROOT, p.open.id, 1);
    expect(await h.bank()).to.equal(FEE);
  });

  it("a claim in a nested position moves up by the owner, then anyone can bring it home", async function () {
    const { owner, buyer, attacker } = ctx.signers;
    const [a, b, c] = [await h.condition(), await h.condition(), await h.condition()];
    await h.ct.connect(buyer).splitPosition(h.token, ROOT, a.id, [1, 2], AMOUNT);
    const a1 = await h.coll(ROOT, a, 1);
    await h.ct.connect(buyer).splitPosition(h.token, a1, b.id, [1, 2], AMOUNT);
    const a1b1 = await h.coll(a1, b, 1);
    await h.ct.connect(buyer).splitPosition(h.token, a1b1, c.id, [1, 2], AMOUNT);
    await h.resolve(c, [1, 0]);
    await h.ct.connect(buyer).redeemPositions(h.token, a1b1, c.id, [1]);
    expect(await h.ct.getAccruedPositionFees(await h.pos(a1b1))).to.equal(FEE);

    await h.resolve(b, [1, 0]);
    await expect(h.ct.connect(attacker).collectPositionFees(h.token, a1, b.id, 1)).to.be.revertedWith("NotContractOwner()");
    await h.ct.connect(owner).collectPositionFees(h.token, a1, b.id, 1);
    expect(await h.ct.getAccruedPositionFees(await h.pos(a1b1))).to.equal(0);
    expect(await h.ct.getAccruedPositionFees(await h.pos(a1))).to.equal(FEE);

    await h.resolve(a, [1, 0]);
    await h.ct.connect(attacker).collectPositionFees(h.token, ROOT, a.id, 1);
    expect(await h.bank()).to.equal(FEE);
  });

  // ---- randomized: every holder and the fee bank can always be paid out ----
  const SEEDS = (process.env.DOE06_SEEDS || "1,2,3").split(",").map(Number);
  for (const seed of SEEDS) {
    it(`random splits, merges, transfers, redemptions and sweeps stay solvent to the last unit (seed ${seed})`, async function () {
      this.timeout(600_000);
      let s = seed * 2654435761 % 4294967296;
      const rnd = (n) => { s = (Math.imul(s ^ (s >>> 15), 2246822519) + 0x9e3779b9) >>> 0; return ((s ^ (s >>> 13)) >>> 0) % n; };
      const pick = (a) => a[rnd(a.length)];
      const { owner, buyer, seller, buyerB, feeReceiver } = ctx.signers;
      const users = [buyer, seller, buyerB];
      const conds = [await h.condition(2), await h.condition(3), await h.condition(2)];
      const partitions = { 2: [[1, 2]], 3: [[1, 2, 4], [1, 6], [2, 5], [3, 4]] };

      // A position is a map "condition index -> index set"; known[key] = { sets, collection, id }.
      const known = new Map();
      const keyOf = (sets) => Object.keys(sets).sort().map((k) => `${k}:${sets[k]}`).join("|");
      async function node(sets) {
        const key = keyOf(sets);
        if (!known.has(key)) {
          let collection = ROOT;
          for (const k of Object.keys(sets).sort()) collection = await h.coll(collection, conds[k], sets[k]);
          known.set(key, { sets, collection, id: key ? await h.pos(collection) : null });
        }
        return known.get(key);
      }
      const without = (sets, c) => { const r = { ...sets }; delete r[c]; return r; };
      const collectionOf = async (sets) => (await node(sets)).collection;
      async function held(user) {
        const out = [];
        for (const n of known.values()) if (n.id) {
          const b = await h.bal(user, n.id);
          if (b.gt(0)) out.push({ ...n, b });
        }
        return out;
      }

      const diamondStart = await h.collateral.balanceOf(ctx.diamondAddress); // the fixture's own market
      let deposited = ethers.BigNumber.from(0), paid = ethers.BigNumber.from(0), swept = ethers.BigNumber.from(0);
      const resolved = new Set();
      const stats = {};
      const count = (k) => (stats[k] = (stats[k] || 0) + 1);
      const tracked = async (user, fn) => {
        const a = await h.collateral.balanceOf(user.address); await fn();
        const d = (await h.collateral.balanceOf(user.address)).sub(a);
        if (d.lt(0)) deposited = deposited.sub(d); else paid = paid.add(d);
      };
      async function resolveRandom(c) {
        const n = conds[c].slots;
        let v = Array.from({ length: n }, () => 0);
        if (rnd(3) === 0) v = v.map(() => 1 + rnd(7)); else v[rnd(n)] = 1;
        await h.resolve(conds[c], v); resolved.add(c); count("resolve");
      }
      async function collectAll() {
        let moved = false;
        for (const n of [...known.values()]) {
          if (!n.id || (await h.ct.getAccruedPositionFees(n.id)).eq(0)) continue;
          const c = Object.keys(n.sets).map(Number).find((k) => resolved.has(k));
          if (c === undefined) continue;
          await h.ct.collectPositionFees(h.token, await collectionOf(without(n.sets, c)), conds[c].id, n.sets[c]);
          count("collect"); moved = true;
        }
        return moved;
      }
      async function sweep() {
        if ((await h.bank()).eq(0)) return;
        const a = await h.collateral.balanceOf(feeReceiver.address);
        await h.adminConfig.connect(owner).withdrawFees(h.token, ethers.constants.MaxUint256);
        swept = swept.add((await h.collateral.balanceOf(feeReceiver.address)).sub(a)); count("sweep");
      }
      async function redeem(user, n, c) {
        await tracked(user, async () =>
          h.ct.connect(user).redeemPositions(h.token, await collectionOf(without(n.sets, c)), conds[c].id, [n.sets[c]]));
        count(Object.keys(n.sets).length > 1 ? "nestedRedeem" : "rootRedeem");
      }

      for (let step = 0; step < 160; step++) {
        if (step === 50 || step === 95) await resolveRandom(step === 50 ? 0 : 1);
        if (rnd(12) === 0) await h.adminConfig.connect(owner).setResolutionFeeBps(pick([0, 37, 200, 500])).catch(() => {});
        const user = pick(users);
        const op = rnd(10);
        const mine = await held(user);
        if (op < 2 || mine.length === 0) { // root split
          const c = rnd(3); const part = pick(partitions[conds[c].slots]);
          for (const set of part) await node({ [c]: set });
          await tracked(user, () => h.ct.connect(user).splitPosition(h.token, ROOT, conds[c].id, part, 1 + rnd(5_000_000)));
          count("rootSplit");
        } else if (op < 5) { // nested split
          const n = pick(mine); const free = [0, 1, 2].filter((c) => !(c in n.sets));
          if (!free.length) continue;
          const c = pick(free); const part = pick(partitions[conds[c].slots]);
          for (const set of part) await node({ ...n.sets, [c]: set });
          await h.ct.connect(user).splitPosition(h.token, n.collection, conds[c].id, part, n.b.mul(1 + rnd(100)).add(99).div(100));
          count("nestedSplit");
        } else if (op < 7) { // merge a full set when held
          const n = pick(mine); const c = Number(pick(Object.keys(n.sets)));
          const part = partitions[conds[c].slots].find((p) => p.includes(n.sets[c])); if (!part) continue;
          const parent = without(n.sets, c);
          let m = n.b;
          for (const set of part) { const b = await h.bal(user, (await node({ ...parent, [c]: set })).id); if (b.lt(m)) m = b; }
          if (m.eq(0)) continue;
          const parentCollection = await collectionOf(parent);
          await tracked(user, () => h.ct.connect(user).mergePositions(h.token, parentCollection, conds[c].id, part, m));
          count((resolved.has(c) ? "late" : "early") + (Object.keys(parent).length ? "NestedMerge" : "RootMerge"));
        } else if (op < 8) { // transfer
          const n = pick(mine); const to = pick(users.filter((u) => u !== user));
          await h.erc1155.connect(user).safeTransferFrom(user.address, to.address, n.id, n.b.add(1).div(2), "0x"); count("transfer");
        } else { // redeem, collect or sweep
          const r = mine.flatMap((n) => Object.keys(n.sets).map(Number).filter((c) => resolved.has(c)).map((c) => [n, c]));
          if (r.length) await redeem(user, ...pick(r));
          if (rnd(3) === 0) { await collectAll(); await sweep(); }
        }
      }

      // Take the fees first, then pay every holder, then take the rest: nobody may be short.
      await resolveRandom(2);
      while (await collectAll());
      await sweep();
      for (const user of users) {
        for (let again = true; again; ) {
          again = false;
          for (const n of await held(user)) {
            if ((await h.bal(user, n.id)).eq(0)) continue;
            await redeem(user, n, Number(pick(Object.keys(n.sets)))); again = true;
          }
        }
      }
      while (await collectAll());
      await sweep();

      const left = (await h.collateral.balanceOf(ctx.diamondAddress)).sub(diamondStart);
      const actions = Object.values(stats).reduce((a, b) => a + b, 0);
      if (process.env.DOE06_VERBOSE) console.log(JSON.stringify({ seed, deposited: +deposited, paid: +paid, swept: +swept, left: +left, stats }));
      expect(deposited.sub(paid).sub(swept)).to.equal(left);
      expect(left).to.be.gte(0);
      expect(left).to.be.lt(actions * 4); // rounding only (DOE-21: under one unit per position paid)
      expect(stats.nestedRedeem).to.be.gt(0);
      expect(swept).to.be.gt(0);
    });
  }
});
