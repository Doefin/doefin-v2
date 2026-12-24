/* global ethers */
/**
 * SCRUM-492 — staging (Base Sepolia) checked on a local fork of its tip: the contracts merged into dev
 * in PR #44, the governance setup (DOE-01, DOE-14) and the first upgrade through it.
 *
 * Nothing is sent to a live network and nothing is written under deployments/. The owner Safe's
 * owners, the guardian Safe's owners, a market maker and the operator are impersonated on the fork;
 * every owner call goes through the real AccessManager and the real Safes (execTransaction with the
 * owners' approved hashes, a 2-of-3 threshold), as it will live. Checks, in order:
 *   - the state: the owner is the AccessManager of the setup record, the owner Safe is 2-of-3, the
 *     guardian Safe is separate, the roles and the 3-hour delay are as planned, every facet carries
 *     this build's code;
 *   - the old route is closed: the owner Safe calling the Diamond directly, the Safe's signer calling
 *     it, a delayed call executed without a schedule, a stranger scheduling, and one signature on the
 *     owner Safe are each refused;
 *   - market creation: a difficulty market; MiningDuration (DOE-23) and BlockCount refused; a target
 *     whose period has begun refused (DOE-27); a stranger refused;
 *   - delayed calls: two owner conditions and a void scheduled through the owner Safe, refused early,
 *     executed after 3 hours; the guardian cancels a scheduled fee change that then cannot run;
 *   - positions and trading: split, merge, transfer; an outside ERC-1155 refused (DOE-25);
 *     matchOrders on the three paths (Complementary with fees); fillOrder buy (DOE-16) and sell; the
 *     fee cap; a non-operator refused; cancelOrder and incrementNonce;
 *   - immediate calls: the owner Safe pauses and unpauses (signed by the two signers that are not
 *     PRIVATE_KEY, too), the guardian pauses and is refused an unpause, withdrawFees pays the bank out;
 *   - resolution: the resolver reports and the winner redeems; the voided market redeems half each;
 *   - the minimal upgrade (scripts/upgrades/governance-test-cut.js, the same function the live runs
 *     call): run 1 schedules the cut, a rerun waits, the guardian could cancel it, run 2 after the delay
 *     executes it and its post-check passes; trading and the market views work after it;
 *   - the operator, the fee receiver and the pause flag are as they were.
 *
 * Run:  npm run staging:rehearse:sepolia     Needs BASE_SEPOLIA_RPC_ENDPOINT (an archive endpoint).
 * Forks 10 blocks behind the tip unless FORK_BLOCK_NUMBER says otherwise, at the wall-clock time.
 */

const hre = require("hardhat");
const fs = require("fs");
const os = require("os");
const path = require("path");
const plan = require("../governance/lib/access-manager-plan.js");
const { forkBaseSepolia, increase, refusal, SAFE_ABI } = require("../governance/rehearse-governance-fork.js");
const { runOperation, latestSetupRecord } = require("../governance/operation.js");
const { runTestCut, FACET, sampleMarkets, creationBlock } = require("../upgrades/governance-test-cut.js");
const { BASE_SEPOLIA_DIAMOND } = require("../upgrades/upgrade-scrum521-oracle-reorg-underflow.js");
const { COLLATERALS, impersonate, readRouting, routingDiff } = require("../upgrades/upgrade-scrum559-market-orders.js");
const { FacetCutAction, _test: round2 } = require("../upgrades/upgrade-scrum492-certik-round2.js");
const { BUY, SELL, pad, toBigInt, snapshotted, decodeRevert } = require("../../test/utils/safeSettlementFixture.js");

const { network } = hre;
const Z = ethers.constants.AddressZero;
const H0 = ethers.constants.HashZero;
const MAX = ethers.constants.MaxUint256;
const HOUR = 3600;
const DELAY = 3 * HOUR;
const HUNDRED_ETH = "0x56BC75E2D63100000";
const PERIOD = 2016;
const FEE_BPS = 40n;
const MULTISEND_CALL_ONLY = "0x9641d764fc13c8B624c04430C7356C1C7C8102e2"; // Safe 1.4.1
const EXECUTION_SUCCESS = ethers.utils.id("ExecutionSuccess(bytes32,uint256)");
/** The owner Safe's first signer: PRIVATE_KEY's account, and a market maker on staging. */
const PRIVATE_KEY_SIGNER = "0x4EB98f6284C41142f8bEc04Bdb08A75f37592894";
const ORDER_TYPE = {
  DoefinOrder: [
    { name: "salt", type: "uint256" },
    { name: "maker", type: "address" },
    { name: "signer", type: "address" },
    { name: "positionId", type: "bytes32" },
    { name: "collateralToken", type: "address" },
    { name: "side", type: "uint8" },
    { name: "amount", type: "uint128" },
    { name: "pricePerToken", type: "uint128" },
    { name: "expiration", type: "uint64" },
    { name: "nonce", type: "uint256" },
  ],
};

let passed = 0;
const failed = [];
function check(ok, msg) {
  if (ok) passed++;
  else failed.push(msg);
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${msg}`);
}
const skip = (msg) => console.log(`  SKIP  ${msg}`);
const section = (title) => console.log(`\n=== ${title} ===`);
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

/** "OK" when `fn` succeeds, otherwise the revert's name, decoded with the Diamond's errors and `extra`. */
async function outcome(fn, extra = []) {
  try {
    const r = await fn();
    if (r && typeof r.wait === "function") await r.wait();
    return "OK";
  } catch (e) {
    const decoded = decodeRevert(e);
    // An error the Diamond's ABI does not list (the manager's): decode it with `extra`.
    const raw = decoded.raw || (/return data: (0x[0-9a-fA-F]+)/.exec(String(e.message)) || [])[1];
    if (raw && raw.length >= 10) {
      for (const iface of extra) {
        try {
          return iface.parseError(raw).name;
        } catch {
          // not this interface's error
        }
      }
    }
    return decoded.name;
  }
}

function listDeployments(dir = path.join(hre.config.paths.root, "deployments"), out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listDeployments(full, out);
    else out.push(full);
  }
  return out.sort();
}

const quantity = (slot) => "0x" + BigInt(slot).toString(16);
const word = (value) => ethers.utils.hexZeroPad("0x" + BigInt(value).toString(16), 32);

/** Set `holder`'s balance of a standard ERC-20 by finding its balance mapping slot (fork only). */
async function deal(token, holder, amount) {
  const contract = await ethers.getContractAt("MockERC20", token);
  for (let slot = 0; slot < 60; slot++) {
    for (const [types, values] of [[["address", "uint256"], [holder, slot]], [["uint256", "address"], [slot, holder]]]) {
      const key = ethers.utils.keccak256(ethers.utils.defaultAbiCoder.encode(types, values));
      const original = await ethers.provider.getStorageAt(token, key);
      await network.provider.send("hardhat_setStorageAt", [token, quantity(key), word(amount)]);
      if (toBigInt(await contract.balanceOf(holder)) === BigInt(amount)) return;
      await network.provider.send("hardhat_setStorageAt", [token, quantity(key), ethers.utils.hexZeroPad(original, 32)]);
    }
  }
  throw new Error(`Could not find the balance slot of ${token}`);
}

function multiSend(transactions) {
  const packed = ethers.utils.hexConcat(transactions.map((t) => ethers.utils.solidityPack(["uint8", "address", "uint256", "uint256", "bytes"], [0, t.to, 0, ethers.utils.hexDataLength(t.data), t.data])));
  return { to: MULTISEND_CALL_ONLY, data: new ethers.utils.Interface(["function multiSend(bytes)"]).encodeFunctionData("multiSend", [packed]), operation: 1 };
}

/**
 * The Safe route on the fork, as the live Safe runs it: the owners `pick` chooses approve the Safe
 * transaction hash, then a relayer calls execTransaction with their approvals as the signatures.
 * `pick(owners, threshold)` defaults to the first `threshold` owners by address.
 */
function safeClient(pick = (owners, threshold) => [...owners].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1)).slice(0, threshold), log = []) {
  const safeAt = (address) => new ethers.Contract(address, SAFE_ABI, ethers.provider);
  return {
    proposeAndExecute: async ({ safeAddress, transactions }) => {
      const { to, data, operation } = transactions.length === 1 ? { ...transactions[0], operation: 0 } : multiSend(transactions);
      const safe = safeAt(safeAddress);
      const safeTxHash = await safe.getTransactionHash(to, 0, data, operation, 0, 0, 0, Z, Z, await safe.nonce());
      const signers = [...pick(await safe.getOwners(), (await safe.getThreshold()).toNumber())].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
      for (const owner of signers) await (await safe.connect(await impersonate(owner)).approveHash(safeTxHash)).wait();
      const signatures = ethers.utils.hexConcat(signers.flatMap((owner) => [ethers.utils.hexZeroPad(owner, 32), H0, "0x01"]));
      const [relayer] = await ethers.getSigners();
      const receipt = await (await safe.connect(relayer).execTransaction(to, 0, data, operation, 0, 0, 0, Z, Z, signatures, { gasLimit: 8_000_000 })).wait();
      if (!receipt.logs.some((l) => same(l.address, safeAddress) && l.topics[0] === EXECUTION_SUCCESS)) throw new Error(`No ExecutionSuccess from Safe ${safeAddress}: the inner call reverted`);
      log.push({ safeAddress, signers, gas: receipt.gasUsed.toNumber() });
      return { safeTxHash, executionTxHash: receipt.transactionHash, blockNumber: receipt.blockNumber };
    },
  };
}

async function main() {
  if (network.name !== "hardhat") throw new Error(`Run on the in-process hardhat network (the script forks Base Sepolia itself), not "${network.name}"`);
  // hardhat.config.js loads .env: a ceremony variable left in it must not steer a rehearsal.
  for (const k of ["DRY_RUN", "SKIP_VERIFY", "DIAMOND_ADDRESS", "MANAGER_ADDRESS", "SAFE_ADDRESS", "ACTION", "FN", "ARGS", "OPERATION_ID", "CALLER", "NEW_MARKET_DATA_FACET_ADDRESS"]) delete process.env[k];
  const deploymentsBefore = listDeployments();
  const setup = latestSetupRecord(path.join(hre.config.paths.root, "deployments", "baseSepolia"));
  if (!setup) throw new Error("No AccessManager setup record under deployments/baseSepolia");
  const live = new ethers.providers.StaticJsonRpcProvider(process.env.BASE_SEPOLIA_RPC_ENDPOINT);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "staging-rehearsal-"));
  const ledgerFile = path.join(tmp, "governance-operations.json");

  const fork = await forkBaseSepolia();
  const d = BASE_SEPOLIA_DIAMOND;
  const at = (n) => ethers.getContractAt(n, d);
  const loupe = await at("DiamondLoupeFacet");
  const cutter = await at("IDiamondCut");
  const settlementAdmin = await at("SettlementAdminFacet");
  const adminConfig = await at("AdminConfigFacet");
  const settlement = await at("SettlementFacet");
  const nonces = await at("NonceManagerFacet");
  const erc1155 = await at("ERC1155Facet");
  const ctf = await at("ConditionalTokensFacet");
  const condMgr = await at("ConditionManagerFacet");
  const marketData = await at("MarketDataFacet");
  const accessControl = await at("AccessControlFacet");
  const oracle = await at("IDoefinBlockHeaderOracle");
  const owner = await (await at("OwnershipFacet")).owner();
  const manager = plan.managerAt(owner, ethers.provider);
  const ownerSafeAddress = ethers.utils.getAddress(setup.ownerSafe.address);
  const guardianSafeAddress = ethers.utils.getAddress(setup.guardianSafe.address);
  const ownerSafe = new ethers.Contract(ownerSafeAddress, SAFE_ABI, ethers.provider);
  const guardianSafe = new ethers.Contract(guardianSafeAddress, SAFE_ABI, ethers.provider);
  const safeOwners = await ownerSafe.getOwners();
  const safeThreshold = (await ownerSafe.getThreshold()).toNumber();
  const guardianOwners = await guardianSafe.getOwners();
  const operatorAddress = await settlementAdmin.getOperator();
  const operator = await impersonate(operatorAddress);
  const [feeReceiver] = await adminConfig.getFees();
  const maxFeeBps = BigInt(await adminConfig.getMaxFeeRate());
  const staleness = await adminConfig.getMaxOracleStaleness();
  const token = COLLATERALS.mUSDT;
  const collateral = await ethers.getContractAt("MockERC20", token);
  const U = toBigInt(await adminConfig.getCollateralUnit(token));
  const tip = await oracle.getLatestBlockHeader();
  const tipHeight = tip.blockNumber.toNumber();
  const tipAge = (await ethers.provider.getBlock("latest")).timestamp - Number(tip.timestamp);
  const pausedBefore = await settlementAdmin.isTradingPaused();
  const errorsIfaces = [manager.interface, new ethers.utils.Interface(["error AccessManagerNotScheduled(bytes32)", "error AccessManagerUnauthorizedCall(address,address,bytes4)"])];

  console.log("==========================================================");
  console.log("  SCRUM-492 — staging on a fork of Base Sepolia: contracts, governance, test upgrade");
  console.log("==========================================================");
  console.log(`  Fork block ${fork.blockNumber}  Diamond ${d}`);
  console.log(`  Owner      ${owner} (AccessManager)`);
  console.log(`  Owner Safe ${ownerSafeAddress}: ${safeThreshold}-of-${safeOwners.length}, ${safeOwners.join(", ")}`);
  console.log(`  Guardian   ${guardianSafeAddress}: ${(await guardianSafe.getThreshold()).toString()}-of-${guardianOwners.length}, ${guardianOwners.join(", ")}`);
  console.log(`  Operator   ${operatorAddress}  max fee ${maxFeeBps} bps  paused ${pausedBefore}  fee receiver ${feeReceiver}`);
  console.log(`  Oracle     tip ${tipHeight}, ${tipAge} s old (limit ${staleness} s)`);

  // ---------------------------------------------------------------- the state
  section("The state on staging");
  check(same(owner, setup.manager), `the Diamond's owner is the AccessManager of the setup record, ${setup.manager}`);
  check(safeThreshold === 2 && safeOwners.length === 3, `the owner Safe is 2-of-3 (${safeThreshold}-of-${safeOwners.length})`);
  check(!guardianOwners.some((g) => safeOwners.some((o) => same(o, g))), "the guardian Safe shares no signer with the owner Safe");
  const cutData = cutter.interface.encodeFunctionData("diamondCut", [[], Z, "0x"]);
  const sel = (iface, fn) => iface.getSighash(fn);
  const [delayedMember, delayedDelay] = await manager.hasRole(plan.ROLE.DELAYED, ownerSafeAddress);
  check(delayedMember && Number(delayedDelay) === DELAY, `the owner Safe holds DELAYED with a ${Number(delayedDelay) / HOUR} h delay`);
  const canCut = await manager.canCall(ownerSafeAddress, d, sel(cutter.interface, "diamondCut"));
  check(canCut[0] === false && Number(canCut[1]) === DELAY, "diamondCut from the owner Safe must be scheduled and wait 3 hours");
  const guardianPause = await manager.canCall(guardianSafeAddress, d, sel(settlementAdmin.interface, "pauseTrading"));
  const guardianUnpause = await manager.canCall(guardianSafeAddress, d, sel(settlementAdmin.interface, "unpauseTrading"));
  const guardianCut = await manager.canCall(guardianSafeAddress, d, sel(cutter.interface, "diamondCut"));
  check(guardianPause[0] === true && guardianUnpause[0] === false && Number(guardianUnpause[1]) === 0 && Number(guardianCut[1]) === 0, "the guardian Safe may pause at once and nothing else");
  const code = await round2.codeNotFromThisBuild(loupe);
  check(code.problems.length === 0, `all ${Object.keys(code.matched).length} routed facets carry this build's code (dev)${code.problems.length ? `: ${code.problems.join("; ")}` : ""}`);
  check(await accessControl.isMarketMaker(PRIVATE_KEY_SIGNER), `${PRIVATE_KEY_SIGNER} is a market maker`);

  // ---------------------------------------------------------------- the old route is closed
  section("No owner call without the manager, and none with one signature");
  const safeSigner = await impersonate(ownerSafeAddress);
  const keySigner = await impersonate(PRIVATE_KEY_SIGNER);
  let r = await outcome(() => settlementAdmin.connect(safeSigner).pauseTrading());
  check(r === "NotContractOwner", `the owner Safe calling pauseTrading on the Diamond directly is refused: ${r}`);
  r = await outcome(() => cutter.connect(safeSigner).diamondCut([], Z, "0x"));
  check(r === "NotContractOwner", `the owner Safe calling diamondCut on the Diamond directly is refused: ${r}`);
  r = await outcome(() => adminConfig.connect(keySigner).setMaxFeeRate(1));
  check(r === "NotContractOwner", `a Safe signer calling setMaxFeeRate directly is refused: ${r}`);
  r = await outcome(() => manager.connect(safeSigner).execute(d, cutData), errorsIfaces);
  check(r === "AccessManagerNotScheduled", `the owner Safe executing a diamondCut that was never scheduled is refused: ${r}`);
  const stranger = ethers.Wallet.createRandom().connect(ethers.provider);
  await network.provider.send("hardhat_setBalance", [stranger.address, HUNDRED_ETH]);
  r = await outcome(() => manager.connect(stranger).schedule(d, cutData, 0), errorsIfaces);
  check(r === "AccessManagerUnauthorizedCall", `a stranger scheduling a diamondCut is refused: ${r}`);
  const pauseViaManager = manager.interface.encodeFunctionData("execute", [d, settlementAdmin.interface.encodeFunctionData("pauseTrading")]);
  const oneSig = await refusal(async () => {
    const hash = await ownerSafe.getTransactionHash(owner, 0, pauseViaManager, 0, 0, 0, 0, Z, Z, await ownerSafe.nonce());
    await (await ownerSafe.connect(keySigner).approveHash(hash)).wait();
    const [relayer] = await ethers.getSigners();
    await (await ownerSafe.connect(relayer).execTransaction(owner, 0, pauseViaManager, 0, 0, 0, 0, Z, Z, ethers.utils.hexConcat([ethers.utils.hexZeroPad(PRIVATE_KEY_SIGNER, 32), H0, "0x01"]), { gasLimit: 1_000_000 })).wait();
  }, "GS020");
  check(oneSig === null && (await settlementAdmin.isTradingPaused()) === pausedBefore, `one signature on the owner Safe is refused (GS020: the threshold is 2)${oneSig ? `: ${oneSig}` : ""}`);

  // ---------------------------------------------------------------- market creation
  section("Market creation (a market maker)");
  const mm = keySigner;
  await deal(token, mm.address, 1_000_000n * U);
  await (await collateral.connect(mm).approve(d, MAX)).wait();
  await (await erc1155.connect(mm).setApprovalForAll(d, true)).wait();
  const startMs = Date.now();
  let seq = 0;
  const tag = () => `staging-rehearsal-${startMs}-${seq++}`;
  const difficultyArgs = (target) => [0, ethers.utils.defaultAbiCoder.encode(["uint256", "uint256"], [100_000_000_000_000n, target]), 2, "ipfs://staging-rehearsal", ethers.utils.id(tag())];
  const durationArgs = () => [3, ethers.utils.defaultAbiCoder.encode(["uint256", "uint256", "uint256[]"], [tipHeight + 1, 12, [5400, 9000]]), 3, "ipfs://staging-rehearsal", ethers.utils.id(tag())];
  const blockCountArgs = () => [2, ethers.utils.defaultAbiCoder.encode(["uint256", "uint256", "uint256[]"], [Number(tip.timestamp) + 86400, 3600, [5, 7]]), 3, "ipfs://staging-rehearsal", ethers.utils.id(tag())];
  const farTarget = (Math.floor(tipHeight / PERIOD) + 2) * PERIOD;
  const decided = tipHeight + 1; // above the tip, but its difficulty is fixed already (or within the margin)
  const past = Math.floor(tipHeight / PERIOD) * PERIOD; // the current period's first block, below the tip
  const fresh = tipAge + 30 <= staleness;
  let voidMarket = null;
  if (fresh) {
    const created = await snapshotted(() => outcome(() => condMgr.connect(mm).createConditionWithMetadata(...difficultyArgs(farTarget))));
    check(created === "OK", `a difficulty market on target ${farTarget} is created`);
    r = await outcome(() => condMgr.connect(mm).createConditionWithMetadata(...durationArgs()));
    check(r === "OracleAdapter_QuestionTypeDisabled", `a MiningDuration market is refused: ${r} — DOE-23`);
    r = await outcome(() => condMgr.connect(mm).createConditionWithMetadata(...blockCountArgs()));
    check(r === "OracleAdapter_QuestionTypeDisabled", `a BlockCount market is refused: ${r}`);
    r = await outcome(() => condMgr.connect(mm).createConditionWithMetadata(...difficultyArgs(decided)));
    check(r === "OracleAdapter_DifficultyAlreadyDecided", `a market on target ${decided}, the next block, whose difficulty is already decided, is refused: ${r} — DOE-27`);
    r = await outcome(() => condMgr.connect(mm).createConditionWithMetadata(...difficultyArgs(past)));
    check(r === "ValueOutOfRange", `a market on target ${past}, below the oracle's tip, is refused: ${r}`);
    r = await outcome(() => condMgr.connect(stranger).createConditionWithMetadata(...difficultyArgs(farTarget)));
    check(r !== "OK", `a stranger creating a market is refused: ${r}`);
    // The market the owner voids below: created, split, then cancelled by its creator.
    const args = difficultyArgs(farTarget);
    const [conditionId] = await condMgr.connect(mm).callStatic.createConditionWithMetadata(...args);
    await (await condMgr.connect(mm).createConditionWithMetadata(...args)).wait();
    await (await ctf.connect(mm).splitPosition(token, H0, conditionId, [1, 2], (100n * U).toString())).wait();
    r = await outcome(() => condMgr.connect(mm).cancelCondition(conditionId));
    check(r === "OK" && !(await condMgr.getCondition(conditionId)).active, `its creator cancels a market at once (${r})`);
    voidMarket = { conditionId, amount: 100n * U };
  } else {
    r = await outcome(() => condMgr.connect(mm).createConditionWithMetadata(...difficultyArgs(farTarget)));
    check(r === "OracleAdapter_OracleStale", `the oracle's tip is ${tipAge} s old, past the ${staleness} s limit: creation is refused (${r})`);
    skip("the other creation checks and the voided market: they need a fresh oracle tip");
  }

  // ---------------------------------------------------------------- delayed calls
  section("Delayed calls: scheduled by the owner Safe, executed after 3 hours");
  const client = safeClient();
  const op = (o) => runOperation({ managerAddress: owner, diamond: d, safeClient: client, ledgerFile, ...o });
  const ledger = () => JSON.parse(fs.readFileSync(ledgerFile, "utf8")).operations;
  const resolver = ethers.Wallet.createRandom().connect(ethers.provider);
  await network.provider.send("hardhat_setBalance", [resolver.address, HUNDRED_ETH]);
  const questions = { trade: ethers.utils.id(tag()), resolve: ethers.utils.id(tag()) };
  const conditionOf = (questionId) => ethers.utils.solidityKeccak256(["address", "bytes32", "uint8"], [resolver.address, questionId, 2]);
  const createTrade = await op({ action: "schedule", fn: "createCondition", args: [resolver.address, questions.trade, 2, "ipfs://staging-rehearsal"], safeAddress: ownerSafeAddress });
  const createResolve = await op({ action: "schedule", fn: "createCondition", args: [resolver.address, questions.resolve, 2, "ipfs://staging-rehearsal"], safeAddress: ownerSafeAddress });
  const voiding = voidMarket ? await op({ action: "schedule", fn: "voidCondition", args: [voidMarket.conditionId], safeAddress: ownerSafeAddress }) : null;
  const feeChange = await op({ action: "schedule", fn: "setMaxFeeRate", args: [Number(maxFeeBps) + 1], safeAddress: ownerSafeAddress });
  const scheduledIds = [createTrade, createResolve, voiding, feeChange].filter(Boolean).map((x) => x.operationId);
  check(scheduledIds.every((id) => ledger().some((x) => x.operationId === id && x.state === "scheduled")), `${scheduledIds.length} calls scheduled, each in the ledger with its time`);
  r = await refusal(() => op({ action: "execute", operationId: createTrade.operationId, safeAddress: ownerSafeAddress }), "becomes executable at");
  check(r === null, `executing a createCondition early is refused${r ? `: ${r}` : ""}`);
  r = await refusal(() => op({ action: "call", fn: "setMaxFeeRate", args: [1], safeAddress: ownerSafeAddress }), "is not immediate");
  check(r === null, `calling setMaxFeeRate at once is refused${r ? `: ${r}` : ""}`);
  await op({ action: "cancel", operationId: feeChange.operationId, safeAddress: guardianSafeAddress });
  check(ledger().find((x) => x.operationId === feeChange.operationId).state === "cancelled", "the guardian Safe cancels the scheduled fee change");
  await increase(DELAY - 60);
  r = await refusal(() => op({ action: "execute", operationId: createTrade.operationId, safeAddress: ownerSafeAddress }), "becomes executable at");
  check(r === null, `a minute before the 3 hours end it is still refused${r ? `: ${r}` : ""}`);
  await increase(60);
  for (const s of [createTrade, createResolve, voiding].filter(Boolean)) await op({ action: "execute", operationId: s.operationId, safeAddress: ownerSafeAddress });
  check((await condMgr.getCondition(conditionOf(questions.trade))).creator !== Z && (await condMgr.getCondition(conditionOf(questions.resolve))).creator !== Z, "after 3 hours both owner conditions exist");
  if (voidMarket) {
    const payouts = (await ctf.getPayoutNumerators(voidMarket.conditionId)).map(Number);
    check(payouts.length === 2 && payouts[0] === payouts[1] && payouts[0] > 0, `the cancelled market is voided: payouts ${payouts.join(", ")}`);
  }
  check([createTrade, createResolve, voiding].filter(Boolean).every((s) => ledger().find((x) => x.operationId === s.operationId).state === "executed"), "the ledger marks them executed");
  r = await refusal(() => op({ action: "execute", operationId: feeChange.operationId, safeAddress: ownerSafeAddress }), "is not scheduled");
  check(r === null && BigInt(await adminConfig.getMaxFeeRate()) === maxFeeBps, `the cancelled fee change cannot run; the cap is still ${maxFeeBps} bps${r ? `: ${r}` : ""}`);
  r = await refusal(() => op({ action: "execute", operationId: createTrade.operationId, safeAddress: ownerSafeAddress }), "is not scheduled");
  check(r === null, `an executed call cannot run twice${r ? `: ${r}` : ""}`);

  // ---------------------------------------------------------------- positions and trading
  section("Positions and trading");
  const { chainId } = await ethers.provider.getNetwork();
  const domain = { name: "Doefin Exchange", version: "3", chainId, verifyingContract: d };
  check(ethers.utils._TypedDataEncoder.hashDomain(domain) === (await (await at("SignatureVerifierFacet")).getDomainSeparator()), "the EIP-712 domain matches the Diamond's");
  const newTrader = async () => {
    const w = ethers.Wallet.createRandom().connect(ethers.provider);
    await network.provider.send("hardhat_setBalance", [w.address, HUNDRED_ETH]);
    await deal(token, w.address, 10_000n * U);
    await (await collateral.connect(w).approve(d, MAX)).wait();
    await (await erc1155.connect(w).setApprovalForAll(d, true)).wait();
    return w;
  };
  const T = await newTrader();
  const M = await newTrader();
  await deal(token, operatorAddress, 10_000n * U);
  await (await collateral.connect(operator).approve(d, MAX)).wait();
  await (await erc1155.connect(operator).setApprovalForAll(d, true)).wait();
  const bal = async (who) => toBigInt(await collateral.balanceOf(who));
  const pos = async (who, id) => toBigInt(await erc1155.balanceOf(who, id));
  const bank = async () => toBigInt(await adminConfig.getAccruedFees(token));
  /** Split 1000 units and give T, M and the operator 100 of each outcome. */
  const fundMarket = async (conditionId) => {
    await (await ctf.connect(mm).splitPosition(token, H0, conditionId, [1, 2], (1000n * U).toString())).wait();
    const [market] = await marketData.getMarketsByCondition(conditionId);
    if (!market || market.partitions.map(Number).join() !== "1,2") throw new Error(`The split of ${conditionId} registered no binary market`);
    const [A, B] = market.positionIds;
    for (const to of [T.address, M.address, operatorAddress]) for (const p of [A, B]) await (await erc1155.connect(mm).safeTransferFrom(mm.address, to, p, (100n * U).toString(), "0x")).wait();
    return { conditionId, A, B };
  };
  const L = await fundMarket(conditionOf(questions.trade));
  const W = await fundMarket(conditionOf(questions.resolve));
  console.log(`  (markets funded: ${L.conditionId} to trade, ${W.conditionId} to resolve)`);

  // Split, merge, transfer by a trader.
  const [c0, a0, b0] = [await bal(T.address), await pos(T.address, L.A), await pos(T.address, L.B)];
  await (await ctf.connect(T).splitPosition(token, H0, L.conditionId, [1, 2], (10n * U).toString())).wait();
  check((await bal(T.address)) === c0 - 10n * U && (await pos(T.address, L.A)) === a0 + 10n * U && (await pos(T.address, L.B)) === b0 + 10n * U, "a trader splits 10: 10 collateral in, 10 of each outcome out");
  await (await ctf.connect(T).mergePositions(token, H0, L.conditionId, [1, 2], (4n * U).toString())).wait();
  check((await bal(T.address)) === c0 - 6n * U && (await pos(T.address, L.A)) === a0 + 6n * U, "and merges 4 back");
  await (await erc1155.connect(T).safeTransferFrom(T.address, M.address, L.A, (6n * U).toString(), "0x")).wait();
  check((await pos(T.address, L.A)) === a0 && (await pos(M.address, L.A)) === 106n * U, "and transfers 6 outcome tokens to another trader");
  const outside = await (await ethers.getContractFactory("ERC1155Mock")).deploy();
  await (await outside.mint(T.address, 1, 100, "0x")).wait();
  r = await outcome(() => outside.connect(T).safeTransferFrom(T.address, d, 1, 10, "0x"));
  check(r !== "OK", `an outside ERC-1155 token sent to the Diamond is refused: ${r} — DOE-25`);

  // Orders.
  const expiry = (await ethers.provider.getBlock("latest")).timestamp + 7 * 86400;
  let salt = BigInt(startMs) << 64n;
  const ord = (maker, position, side, amount, price, nonce = 0) => ({
    salt: (salt++).toString(),
    maker: maker.address,
    signer: maker.address,
    positionId: pad(position),
    collateralToken: token,
    side,
    amount: amount.toString(),
    pricePerToken: price.toString(),
    expiration: expiry,
    nonce,
  });
  const sign = (signer, order) => signer._signTypedData(domain, ORDER_TYPE, order);
  const p4 = (U * 4n) / 10n;
  const p6 = (U * 6n) / 10n;
  const rate = maxFeeBps < FEE_BPS ? maxFeeBps : FEE_BPS;
  const fee = (p4 * rate) / 10000n; // within the cap, on a 0.4 cash leg
  const overCap = (p4 * maxFeeBps) / 10000n + 1n;
  const matchArgs = async (taker, takerOrder, legs) => [
    takerOrder,
    await sign(taker, takerOrder),
    0,
    legs.map((l) => l.order),
    await Promise.all(legs.map((l) => sign(l.signer, l.order))),
    legs.map(() => 0),
    legs.reduce((n, l) => n + BigInt(l.fill), 0n).toString(),
    legs.map((l) => l.fill.toString()),
    legs.map((l) => (l.takerFee ?? 0n).toString()),
    legs.map((l) => (l.makerFee ?? 0n).toString()),
  ];
  const sendMatch = async (args, from = operator) => outcome(() => settlement.connect(from).matchOrders(...args, { gasLimit: 6_000_000 }));
  const complementary = (mkt, f = 0n) => matchArgs(T, ord(T, mkt.A, BUY, U, p4), [{ signer: M, order: ord(M, mkt.A, SELL, U, p4), fill: U, takerFee: f, makerFee: f }]);
  const mint = (mkt) => matchArgs(T, ord(T, mkt.A, BUY, U, p4), [{ signer: M, order: ord(M, mkt.B, BUY, U, p6), fill: U }]);
  const merge = (mkt) => matchArgs(T, ord(T, mkt.A, SELL, U, p4), [{ signer: M, order: ord(M, mkt.B, SELL, U, p6), fill: U }]);

  let [tc, mc, bk, ta] = [await bal(T.address), await bal(M.address), await bank(), await pos(T.address, L.A)];
  r = await sendMatch(await complementary(L, fee));
  check(r === "OK" && (await bal(T.address)) === tc - p4 - fee && (await bal(M.address)) === mc + p4 - fee && (await bank()) === bk + 2n * fee && (await pos(T.address, L.A)) === ta + U, `Complementary: the buyer pays ${p4 + fee}, the seller gets ${p4 - fee}, ${2n * fee} accrues (${r})`);
  [tc, mc] = [await bal(T.address), await bal(M.address)];
  const supplyA = await pos(T.address, L.A);
  r = await sendMatch(await mint(L));
  check(r === "OK" && (await bal(T.address)) === tc - p4 && (await bal(M.address)) === mc - p6 && (await pos(T.address, L.A)) === supplyA + U, `Mint: 0.4 + 0.6 collateral becomes one of each outcome (${r})`);
  [tc, mc] = [await bal(T.address), await bal(M.address)];
  r = await sendMatch(await merge(L));
  check(r === "OK" && (await bal(T.address)) === tc + p4 && (await bal(M.address)) === mc + p6, `Merge: one of each outcome becomes 0.4 + 0.6 collateral (${r})`);

  let o = ord(M, L.A, BUY, U, p4);
  let [m0, op0, b1] = [await bal(M.address), await bal(operatorAddress), await bank()];
  r = await outcome(async () => settlement.connect(operator).fillOrder(o, await sign(M, o), 0, U.toString(), fee.toString(), { gasLimit: 3_000_000 }));
  check(r === "OK" && m0 - (await bal(M.address)) === p4 + fee && (await bal(operatorAddress)) - op0 === p4 && (await bank()) - b1 === fee, `fillOrder buy: the buyer pays ${p4 + fee} (price plus fee), the operator gets ${p4} — DOE-16 (${r})`);
  o = ord(M, L.A, SELL, U, p4);
  [m0, op0, b1] = [await bal(M.address), await bal(operatorAddress), await bank()];
  r = await outcome(async () => settlement.connect(operator).fillOrder(o, await sign(M, o), 0, U.toString(), fee.toString(), { gasLimit: 3_000_000 }));
  check(r === "OK" && (await bal(M.address)) - m0 === p4 - fee && op0 - (await bal(operatorAddress)) === p4 && (await bank()) - b1 === fee, `fillOrder sell: the seller gets ${p4 - fee}, the operator pays ${p4} (${r})`);
  r = await sendMatch(await complementary(L, overCap));
  check(r === "FeeExceedsMaxRate", `a fee of ${overCap}, over the ${maxFeeBps} bps cap, is refused: ${r}`);
  r = await sendMatch(await complementary(L), T);
  check(r === "UnauthorizedOperator", `matchOrders from anyone but the operator is refused: ${r}`);
  o = ord(M, L.A, BUY, U, p4);
  await (await nonces.connect(M).cancelOrder(o)).wait();
  r = await outcome(async () => settlement.connect(operator).fillOrder(o, await sign(M, o), 0, U.toString(), "0", { gasLimit: 3_000_000 }));
  check(r === "OrderCancelled", `an order its maker cancelled cannot be filled: ${r}`);
  o = ord(M, L.A, BUY, U, p4);
  await (await nonces.connect(M).incrementNonce()).wait();
  r = await outcome(async () => settlement.connect(operator).fillOrder(o, await sign(M, o), 0, U.toString(), "0", { gasLimit: 3_000_000 }));
  check(r === "OrderNonceInvalid", `after incrementNonce an order with the old nonce cannot be filled: ${r}`);
  const nonceNow = (await nonces.getNonce(M.address)).toNumber();
  o = ord(M, L.A, BUY, U, p4, nonceNow);
  r = await outcome(async () => settlement.connect(operator).fillOrder(o, await sign(M, o), 0, U.toString(), "0", { gasLimit: 3_000_000 }));
  check(r === "OK", `an order with the new nonce ${nonceNow} is filled (${r})`);
  const mOrd = (position, side, amount, price) => ord(M, position, side, amount, price, nonceNow);

  // ---------------------------------------------------------------- immediate calls
  section("Immediate calls: pause, unpause, withdraw fees");
  const tradeOnce = async () => sendMatch(await matchArgs(T, ord(T, L.A, BUY, U, p4), [{ signer: M, order: mOrd(L.A, SELL, U, p4), fill: U }]));
  await op({ action: "call", fn: "pauseTrading", args: [], safeAddress: ownerSafeAddress });
  r = await tradeOnce();
  check((await settlementAdmin.isTradingPaused()) === true && r === "TradingIsPaused", `the owner Safe pauses at once; a trade is refused: ${r}`);
  const others = safeOwners.filter((x) => !same(x, PRIVATE_KEY_SIGNER));
  const otherLog = [];
  await runOperation({ managerAddress: owner, diamond: d, safeClient: safeClient(() => others, otherLog), ledgerFile, action: "call", fn: "unpauseTrading", args: [], safeAddress: ownerSafeAddress });
  check((await settlementAdmin.isTradingPaused()) === false && otherLog[0].signers.every((s) => others.some((x) => same(x, s))), `the owner Safe unpauses at once, signed by ${others.join(" and ")} (not PRIVATE_KEY's signer)`);
  r = await tradeOnce();
  check(r === "OK", `trading works again (${r})`);
  await op({ action: "call", fn: "pauseTrading", args: [], safeAddress: guardianSafeAddress });
  check((await settlementAdmin.isTradingPaused()) === true, "the guardian Safe pauses at once");
  r = await refusal(() => op({ action: "call", fn: "unpauseTrading", args: [], safeAddress: guardianSafeAddress }), "is not immediate");
  check(r === null, `the guardian Safe is refused an unpause${r ? `: ${r}` : ""}`);
  r = await refusal(() => op({ action: "schedule", fn: "diamondCut", args: [[], Z, "0x"], safeAddress: guardianSafeAddress }), "not allowed");
  check(r === null, `the guardian Safe cannot schedule an upgrade${r ? `: ${r}` : ""}`);
  await op({ action: "call", fn: "unpauseTrading", args: [], safeAddress: ownerSafeAddress });
  check((await settlementAdmin.isTradingPaused()) === false, "the owner Safe unpauses");
  const accrued = await bank();
  const receiverBefore = await bal(feeReceiver);
  await op({ action: "call", fn: "withdrawFees", args: [token, MAX.toString()], safeAddress: ownerSafeAddress });
  check(accrued > 0n && (await bal(feeReceiver)) - receiverBefore === accrued && (await bank()) === 0n, `withdrawFees runs at once and pays the ${accrued} accrued to the fee receiver`);

  // ---------------------------------------------------------------- resolution
  section("Resolution and redemption");
  await (await ctf.connect(resolver).reportPayouts(questions.resolve, [1, 0])).wait();
  const feeBps = BigInt(await adminConfig.getResolutionFeeBps(W.conditionId));
  const [held, before] = [await pos(T.address, W.A), await bal(T.address)];
  await (await ctf.connect(T).redeemPositions(token, H0, W.conditionId, [1, 2])).wait();
  const due = held - (held * feeBps) / 10000n;
  check((await bal(T.address)) - before === due && (await pos(T.address, W.A)) === 0n && (await pos(T.address, W.B)) === 0n, `the resolver reports outcome A; the winner redeems ${held} for ${due} (resolution fee ${feeBps} bps)`);
  if (voidMarket) {
    const mmBefore = await bal(mm.address);
    await (await ctf.connect(mm).redeemPositions(token, H0, voidMarket.conditionId, [1, 2])).wait();
    check((await bal(mm.address)) - mmBefore === voidMarket.amount, `the voided market redeems half per outcome: ${voidMarket.amount} back for the ${voidMarket.amount} split, no fee`);
  }

  // ---------------------------------------------------------------- the minimal upgrade
  section(`The minimal upgrade: ${FACET} to a byte-identical copy, through the manager`);
  const cutLog = [];
  const cutClient = safeClient(undefined, cutLog);
  // The live markets, sampled once (a few minutes on Base Sepolia); each run reads their views on the fork.
  console.log("  Sampling the live registered markets ...");
  const markets = await sampleMarkets(d, { fromBlock: await creationBlock(d, live), provider: live });
  check(markets.length > 0, `${markets.length} live markets sampled for the view comparison`);
  const cutOpts = { diamond: d, dryRun: false, skipVerify: true, safeAddress: ownerSafeAddress, safeClient: cutClient, ledgerFile, recordDir: tmp, markets, noExit: true };
  const routingBefore = await readRouting(loupe);
  const viewsLive = JSON.stringify(await marketData.getMarketsByCondition(L.conditionId));
  const blockBeforeDry = await ethers.provider.getBlockNumber();
  const dry = await outcome(async () => {
    const res = await runTestCut({ ...cutOpts, dryRun: true });
    if (res.stage !== "dry-run" || !res.operationId) throw new Error(`stage ${res.stage}`);
  });
  check(dry === "OK" && (await ethers.provider.getBlockNumber()) === blockBeforeDry && cutLog.length === 0, `DRY_RUN simulates the cut with the copy's code at its future address and the schedule, and sends nothing (${dry})`);
  const run1 = await runTestCut(cutOpts);
  const newFacet = run1.newFacet;
  check(run1.stage === "scheduled" && Boolean(run1.operationId) && run1.executableAt > 0, `run 1 deploys the copy ${newFacet} and the owner Safe schedules the cut: executable from ${new Date(run1.executableAt * 1000).toISOString()}`);
  check(routingDiff(routingBefore, await readRouting(loupe)).length === 0, "the routing has not changed yet");
  check(ledger().some((x) => x.operationId === run1.operationId && x.state === "scheduled" && x.fn === "diamondCut"), "the ledger holds the scheduled cut");
  const scheduledEv = (await ethers.provider.getTransactionReceipt(run1.txHash)).logs
    .filter((l) => same(l.address, owner))
    .map((l) => manager.interface.parseLog(l))
    .find((e) => e.name === "OperationScheduled" && e.args.operationId === run1.operationId);
  const cutCalldata = cutter.interface.encodeFunctionData("diamondCut", [[[newFacet, FacetCutAction.Replace, run1.selectors]], Z, "0x"]);
  check(Boolean(scheduledEv) && same(scheduledEv.args.caller, ownerSafeAddress) && same(scheduledEv.args.target, d) && scheduledEv.args.data === cutCalldata, "OperationScheduled carries the whole cut: caller the owner Safe, target the Diamond, the Replace of the eight selectors");
  const waiting = await runTestCut({ ...cutOpts, reuse: newFacet });
  check(waiting.stage === "waiting" && cutLog.length === 1, "a rerun before the delay waits and sends nothing");
  r = await refusal(() => op({ action: "execute", operationId: run1.operationId, safeAddress: ownerSafeAddress }), "becomes executable at");
  check(r === null, `executing the cut early is refused${r ? `: ${r}` : ""}`);
  const ledgerCopy = fs.readFileSync(ledgerFile);
  await snapshotted(async () => {
    await op({ action: "cancel", operationId: run1.operationId, safeAddress: guardianSafeAddress });
    await increase(DELAY);
    const after = await refusal(() => op({ action: "execute", operationId: run1.operationId, safeAddress: ownerSafeAddress }), "is not scheduled");
    check(after === null && routingDiff(routingBefore, await readRouting(loupe)).length === 0, `the guardian Safe can cancel the pending cut, which then cannot run${after ? `: ${after}` : ""}`);
  });
  fs.writeFileSync(ledgerFile, ledgerCopy); // the cancel happened only inside the snapshot
  await increase(DELAY);
  const run2 = await runTestCut({ ...cutOpts, reuse: newFacet });
  check(run2.stage === "done" && run2.problems.length === 0 && run2.postCheck?.passed === true && run2.postCheck.viewsCompared > 0, `run 2, after 3 hours, executes the cut and the post-check passes: ${run2.postCheck?.selectorsMoved} selectors moved, ${run2.postCheck?.facetsMatched} facets carry this build, ${run2.postCheck?.viewsCompared} views unchanged${run2.problems.length ? ` — ${run2.problems.join("; ")}` : ""}`);
  check(cutLog.length === 2 && cutLog.every((x) => same(x.safeAddress, ownerSafeAddress) && x.signers.length === 2), `two owner Safe transactions, each with two signatures (gas ${cutLog.map((x) => x.gas).join(", ")})`);
  check(ledger().find((x) => x.operationId === run1.operationId).state === "executed", "the ledger marks the cut executed");
  const moved = routingDiff(routingBefore, await readRouting(loupe));
  check(moved.length === run1.selectors.length && moved.every((s) => same(routingBefore[s], run1.oldFacet)), `exactly ${FACET}'s ${moved.length} selectors moved, from ${run1.oldFacet}`);
  const records = fs.readdirSync(tmp).filter((f) => f.startsWith("scrum492-governance-test-cut-"));
  check(records.length === 3 && JSON.parse(fs.readFileSync(path.join(tmp, records.sort()[2]), "utf8")).postCheck.passed === true, "each run wrote its record; the last holds the passed post-check");
  check(JSON.stringify(await marketData.getMarketsByCondition(L.conditionId)) === viewsLive, `${FACET}'s views read the same through the copy`);
  r = await tradeOnce();
  check(r === "OK", `trading works after the upgrade (${r})`);
  r = await refusal(() => runTestCut({ ...cutOpts, markets: [], reuse: newFacet }), "to compare");
  check(r === null, `a run with no market to read the views on refuses before sending anything${r ? `: ${r}` : ""}`);
  r = await refusal(() => runTestCut({ ...cutOpts, reuse: newFacet }), "already serves");
  check(r === null, `a third run refuses: the copy already serves ${FACET}${r ? `: ${r}` : ""}`);

  // ---------------------------------------------------------------- unchanged
  section("Unchanged");
  check(same(await settlementAdmin.getOperator(), operatorAddress), "the operator is unchanged");
  check(same((await adminConfig.getFees())[0], feeReceiver), "the fee receiver is unchanged");
  check((await settlementAdmin.isTradingPaused()) === pausedBefore, `the pause flag is as it was (${pausedBefore})`);
  check(JSON.stringify(listDeployments()) === JSON.stringify(deploymentsBefore), "nothing was written under deployments/");
  fs.rmSync(tmp, { recursive: true, force: true });

  console.log("\n==========================================================");
  console.log(`  Fork block ${fork.blockNumber}; oracle tip ${tipHeight}, ${tipAge} s old`);
  console.log(`  Owner Safe ${ownerSafeAddress} ${safeThreshold}-of-${safeOwners.length}; manager ${owner}; delay ${DELAY / HOUR} h`);
  console.log(`  REHEARSAL: ${passed} PASS, ${failed.length} FAIL`);
  if (failed.length) failed.forEach((f) => console.log(`     - ${f}`));
  console.log("==========================================================\n");
  if (failed.length) process.exitCode = 1;
}

main()
  .then(() => process.exit(process.exitCode || 0))
  .catch((e) => {
    console.error(`\n❌ rehearsal errored after ${passed} PASS, ${failed.length} FAIL:`, e);
    process.exit(1);
  });
