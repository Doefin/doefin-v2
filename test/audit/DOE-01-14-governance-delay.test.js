// CertiK DOE-01 (CENTRALIZATION) and DOE-14 (CENTRALIZATION) — one owner key could change the
// protocol at once
// ----------------------------------------------------------------------------
// STATUS: MITIGATED (SCRUM-492, CertiK round 2) — the Diamond's owner becomes an unmodified
// OpenZeppelin AccessManager. Changes wait a public delay (7 days on mainnet, 3 hours on Base
// Sepolia), stop actions stay immediate, and a separate guardian Safe can pause trading and cancel any
// pending change. The Diamond's code is unchanged. The plan is scripts/governance/lib/access-manager-plan.js;
// the multisig threshold is set on the Safes themselves and is not tested here.
//
// The owner Safe and the guardian Safe are played by plain accounts: the manager sees only msg.sender.

const { expect } = require("chai");
const { ethers, network, artifacts } = require("hardhat");
const { deployDiamond } = require("../../scripts/deploy.js");
const { DIAMOND_FACETS } = require("../../scripts/upgrades/upgrade-scrum492-certik-round2.js");
const plan = require("../../scripts/governance/lib/access-manager-plan.js");

const { ADMIN_ROLE, ROLE } = plan;
const DELAY = plan.DELAY_BY_NETWORK.hardhat;

async function increase(seconds) {
  await network.provider.send("evm_increaseTime", [seconds]);
  await network.provider.send("evm_mine");
}

describe("CertiK DOE-01 / DOE-14 (CENTRALIZATION) — owner calls go through a delayed AccessManager", function () {
  let deployer, ownerSafe, guardian, stranger, marketMaker;
  let diamond, manager, table, setupLogs;
  let admin, ownership, settlementAdmin, accessControl, errors;
  let snapshot;

  /** The custom error a call reverted with, decoded against the manager and the Diamond's errors. */
  async function revertName(promise) {
    try {
      const tx = await promise;
      if (tx && tx.wait) await tx.wait();
      return "OK";
    } catch (e) {
      const data = e.data ?? e.error?.data ?? e.error?.error?.data;
      const raw = typeof data === "string" ? data : data?.data;
      for (const iface of [manager.interface, errors]) {
        try {
          return iface.parseError(raw).name;
        } catch {
          /* next */
        }
      }
      return `undecoded: ${String(e.message).slice(0, 160)}`;
    }
  }

  const data = (contract, fn, args) => contract.interface.encodeFunctionData(fn, args);

  before(async function () {
    this.timeout(600_000); // the first run compiles the governance build (hardhat.governance.config.js)
    [deployer, ownerSafe, guardian, stranger, marketMaker] = await ethers.getSigners();
    diamond = await deployDiamond();
    ownership = await ethers.getContractAt("OwnershipFacet", diamond);
    admin = await ethers.getContractAt("AdminConfigFacet", diamond);
    settlementAdmin = await ethers.getContractAt("SettlementAdminFacet", diamond);
    accessControl = await ethers.getContractAt("AccessControlFacet", diamond);
    errors = new ethers.utils.Interface((await artifacts.readArtifact("contracts/libraries/Errors.sol:Errors")).abi);

    // As on Base Sepolia: the Diamond is owned by the owner Safe, and a market maker exists.
    await (await ownership.transferOwnership(ownerSafe.address)).wait();
    await (await accessControl.connect(ownerSafe).addMarketMaker(marketMaker.address)).wait();

    // A fresh checkout (CI) has no governance build: `npx hardhat test` compiles only the main one.
    plan.compileGovernance();
    table = await plan.resolveTable();
    manager = await plan.managerFactory(deployer).deploy(deployer.address);
    const deployReceipt = await manager.deployTransaction.wait();
    const calls = plan.configurationCalls({
      iface: manager.interface,
      managerAddress: manager.address,
      diamond,
      table,
      ownerSafe: ownerSafe.address,
      guardianSafe: guardian.address,
      deployer: deployer.address,
      delay: DELAY,
    });
    const setupReceipt = await (await manager.connect(deployer).multicall(calls.map((c) => c.data))).wait();
    setupLogs = [...deployReceipt.logs, ...setupReceipt.logs].filter((l) => l.address === manager.address);
    await (await ownership.connect(ownerSafe).transferOwnership(manager.address)).wait();
  });

  beforeEach(async function () {
    snapshot = await network.provider.send("evm_snapshot");
  });
  afterEach(async function () {
    await network.provider.send("evm_revert", [snapshot]);
  });

  describe("the plan", function () {
    it("names every owner-only function of the fifteen facets, and nothing else", async function () {
      const gated = {};
      for (const name of DIAMOND_FACETS) {
        const fqn = (await artifacts.readArtifact(name)).sourceName + ":" + name;
        Object.assign(gated, plan.ownerGatedFunctions(await artifacts.getBuildInfo(fqn), [name]));
      }
      const inTable = Object.fromEntries(table.diamond.map((f) => [f.selector, `${f.contract}.${f.fn}`]));
      const found = Object.fromEntries(Object.entries(gated).map(([s, f]) => [s, `${f.contract}.${f.fn}`]));
      expect(found).to.deep.equal(inTable);
      expect(Object.keys(found)).to.have.length(22);
    });

    it("the detector sees a creator-or-owner check and a conditional one, and not a mere read of owner()", async function () {
      const names = Object.values(plan.ownerGatedFunctions(await artifacts.getBuildInfo("contracts/facets/ConditionManagerFacet.sol:ConditionManagerFacet"), ["ConditionManagerFacet"])).map((f) => f.fn);
      expect(names).to.include("cancelCondition"); // creator or owner
      const ctf = Object.values(plan.ownerGatedFunctions(await artifacts.getBuildInfo("contracts/facets/ConditionalTokensFacet.sol:ConditionalTokensFacet"), ["ConditionalTokensFacet"])).map((f) => f.fn);
      expect(ctf).to.include("collectPositionFees"); // owner only on the nested path
      const own = Object.values(plan.ownerGatedFunctions(await artifacts.getBuildInfo("contracts/facets/OwnershipFacet.sol:OwnershipFacet"), ["OwnershipFacet"])).map((f) => f.fn);
      expect(own).to.deep.equal(["transferOwnership"]); // owner() reads the owner, it does not check it
    });

    it("every function in the table is routed by the Diamond", async function () {
      const loupe = await ethers.getContractAt("DiamondLoupeFacet", diamond);
      for (const f of table.diamond) expect(await loupe.facetAddress(f.selector), f.fn).to.not.equal(ethers.constants.AddressZero);
    });

    it("the setup leaves exactly the plan: roles, delays, guardian, function roles, and no other grant", async function () {
      const problems = await plan.checkManager({
        manager,
        diamond,
        table,
        ownerSafe: ownerSafe.address,
        guardianSafe: guardian.address,
        deployer: deployer.address,
        delay: DELAY,
        logs: setupLogs,
      });
      expect(problems).to.deep.equal([]);
    });

    it("checkManager notices a member the plan does not have", async function () {
      const problems = await plan.checkManager({
        manager,
        diamond,
        table,
        ownerSafe: ownerSafe.address,
        guardianSafe: stranger.address, // the real guardian now holds a role the plan does not give it
        deployer: guardian.address,
        delay: DELAY,
      });
      expect(problems.join("\n")).to.include(`GUARDIAN of ${guardian.address}: holds a role the plan does not give it`);
    });
  });

  describe("after the handover", function () {
    it("the manager owns the Diamond, and the owner Safe can no longer call it directly", async function () {
      expect(await ownership.owner()).to.equal(manager.address);
      expect(await revertName(settlementAdmin.connect(ownerSafe).pauseTrading())).to.equal("NotContractOwner");
      expect(await revertName(admin.connect(ownerSafe).setMaxOracleStaleness(1))).to.equal("NotContractOwner");
    });

    it("the deployer holds no role", async function () {
      for (const role of [ADMIN_ROLE, ...Object.values(ROLE)]) expect((await manager.hasRole(role, deployer.address))[0]).to.equal(false);
      expect(await revertName(manager.connect(deployer).execute(diamond, data(settlementAdmin, "pauseTrading", [])))).to.equal("AccessManagerUnauthorizedCall");
    });

    it("every delayed function refuses to run unscheduled", async function () {
      for (const f of table.diamond.filter((x) => x.role === ROLE.DELAYED)) {
        const call = f.selector + "00".repeat(64); // the manager refuses before the Diamond decodes anything
        expect(await revertName(manager.connect(ownerSafe).execute(diamond, call)), f.fn).to.equal("AccessManagerNotScheduled");
      }
    });

    it("a delayed change runs only after the delay, once", async function () {
      const call = data(admin, "setMaxOracleStaleness", [1234]);
      await (await manager.connect(ownerSafe).schedule(diamond, call, 0)).wait();
      expect(await revertName(manager.connect(ownerSafe).execute(diamond, call))).to.equal("AccessManagerNotReady");
      await increase(DELAY - 10);
      expect(await revertName(manager.connect(ownerSafe).execute(diamond, call))).to.equal("AccessManagerNotReady");
      await increase(10);
      await (await manager.connect(ownerSafe).execute(diamond, call)).wait();
      expect(await admin.getMaxOracleStaleness()).to.equal(1234);
      expect(await revertName(manager.connect(ownerSafe).execute(diamond, call))).to.equal("AccessManagerNotScheduled");
    });

    it("the schedule is public: OperationScheduled carries the target, the calldata and the time", async function () {
      const call = data(admin, "setMaxOracleStaleness", [99]);
      const receipt = await (await manager.connect(ownerSafe).schedule(diamond, call, 0)).wait();
      const ev = receipt.events.find((e) => e.event === "OperationScheduled");
      const block = await ethers.provider.getBlock(receipt.blockNumber);
      expect(ev.args.target).to.equal(diamond);
      expect(ev.args.data).to.equal(call);
      expect(ev.args.caller).to.equal(ownerSafe.address);
      expect(ev.args.schedule).to.equal(block.timestamp + DELAY);
    });

    it("a scheduled change not executed within a week of becoming ready expires", async function () {
      const call = data(admin, "setMaxOracleStaleness", [77]);
      await (await manager.connect(ownerSafe).schedule(diamond, call, 0)).wait();
      await increase(DELAY + (await manager.expiration()));
      expect(await revertName(manager.connect(ownerSafe).execute(diamond, call))).to.equal("AccessManagerExpired");
    });

    it("the stop actions run at once for the owner Safe", async function () {
      await (await manager.connect(ownerSafe).execute(diamond, data(settlementAdmin, "pauseTrading", []))).wait();
      expect(await settlementAdmin.isTradingPaused()).to.equal(true);
      await (await manager.connect(ownerSafe).execute(diamond, data(settlementAdmin, "unpauseTrading", []))).wait();
      expect(await settlementAdmin.isTradingPaused()).to.equal(false);
      await (await manager.connect(ownerSafe).execute(diamond, data(accessControl, "removeMarketMaker", [marketMaker.address]))).wait();
      expect(await accessControl.isMarketMaker(marketMaker.address)).to.equal(false);
    });

    it("adding a market maker back waits for the delay", async function () {
      await (await manager.connect(ownerSafe).execute(diamond, data(accessControl, "removeMarketMaker", [marketMaker.address]))).wait();
      const call = data(accessControl, "addMarketMaker", [marketMaker.address]);
      expect(await revertName(manager.connect(ownerSafe).execute(diamond, call))).to.equal("AccessManagerNotScheduled");
      await (await manager.connect(ownerSafe).schedule(diamond, call, 0)).wait();
      await increase(DELAY);
      await (await manager.connect(ownerSafe).execute(diamond, call)).wait();
      expect(await accessControl.isMarketMaker(marketMaker.address)).to.equal(true);
    });

    it("a function a later cut adds needs ADMIN, behind the delay", async function () {
      const [immediate, wait] = await manager.canCall(ownerSafe.address, diamond, "0xdeadbeef");
      expect(immediate).to.equal(false);
      expect(wait).to.equal(DELAY);
      expect((await manager.canCall(guardian.address, diamond, "0xdeadbeef"))[0]).to.equal(false);
    });
  });

  describe("the guardian", function () {
    it("pauses trading at once, and can do nothing else to the Diamond", async function () {
      await (await manager.connect(guardian).execute(diamond, data(settlementAdmin, "pauseTrading", []))).wait();
      expect(await settlementAdmin.isTradingPaused()).to.equal(true);
      expect(await revertName(manager.connect(guardian).execute(diamond, data(settlementAdmin, "unpauseTrading", [])))).to.equal("AccessManagerUnauthorizedCall");
      for (const f of table.diamond.filter((x) => x.role !== ROLE.GUARDIAN)) {
        const call = f.selector + "00".repeat(64);
        expect(await revertName(manager.connect(guardian).execute(diamond, call)), f.fn).to.equal("AccessManagerUnauthorizedCall");
        expect(await revertName(manager.connect(guardian).schedule(diamond, call, 0)), f.fn).to.equal("AccessManagerUnauthorizedCall");
      }
    });

    it("cancels a pending upgrade", async function () {
      const cutter = await ethers.getContractAt("IDiamondCut", diamond);
      const call = data(cutter, "diamondCut", [[], ethers.constants.AddressZero, "0x"]);
      await (await manager.connect(ownerSafe).schedule(diamond, call, 0)).wait();
      await (await manager.connect(guardian).cancel(ownerSafe.address, diamond, call)).wait();
      await increase(DELAY);
      expect(await revertName(manager.connect(ownerSafe).execute(diamond, call))).to.equal("AccessManagerNotScheduled");
    });

    it("cancels a pending change to the manager's own settings", async function () {
      const call = data(manager, "grantRole", [ROLE.IMMEDIATE, stranger.address, 0]);
      expect(await revertName(manager.connect(ownerSafe).grantRole(ROLE.IMMEDIATE, stranger.address, 0))).to.equal("AccessManagerNotScheduled");
      await (await manager.connect(ownerSafe).schedule(manager.address, call, 0)).wait();
      await (await manager.connect(guardian).cancel(ownerSafe.address, manager.address, call)).wait();
      await increase(DELAY);
      expect(await revertName(manager.connect(ownerSafe).execute(manager.address, call))).to.equal("AccessManagerNotScheduled");
      expect((await manager.hasRole(ROLE.IMMEDIATE, stranger.address))[0]).to.equal(false);
    });

    it("cannot cancel its own removal, which takes the full delay", async function () {
      const call = data(manager, "revokeRole", [ROLE.GUARDIAN, guardian.address]);
      await (await manager.connect(ownerSafe).schedule(manager.address, call, 0)).wait();
      expect(await revertName(manager.connect(guardian).cancel(ownerSafe.address, manager.address, call))).to.equal("AccessManagerUnauthorizedCancel");
      expect(await revertName(manager.connect(ownerSafe).execute(manager.address, call))).to.equal("AccessManagerNotReady");
      await increase(DELAY);
      await (await manager.connect(ownerSafe).execute(manager.address, call)).wait();
      expect(await revertName(manager.connect(guardian).execute(diamond, data(settlementAdmin, "pauseTrading", [])))).to.equal("AccessManagerUnauthorizedCall");
    });

    it("a stranger can neither execute, schedule nor cancel", async function () {
      const call = data(admin, "setMaxOracleStaleness", [5]);
      expect(await revertName(manager.connect(stranger).execute(diamond, data(settlementAdmin, "pauseTrading", [])))).to.equal("AccessManagerUnauthorizedCall");
      expect(await revertName(manager.connect(stranger).schedule(diamond, call, 0))).to.equal("AccessManagerUnauthorizedCall");
      await (await manager.connect(ownerSafe).schedule(diamond, call, 0)).wait();
      expect(await revertName(manager.connect(stranger).cancel(ownerSafe.address, diamond, call))).to.equal("AccessManagerUnauthorizedCancel");
    });
  });
});
