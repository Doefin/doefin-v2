/* global ethers */
/**
 * SCRUM-492 (CertiK DOE-01, DOE-14) — the AccessManager handover rehearsed on a local fork of Base
 * Sepolia, through the real owner Safe (its owners impersonated) and a real guardian Safe (Safe 1.4.1,
 * created on the fork). Checks, in order:
 *   - the refusals, each before anything is sent: Base mainnet; a guardian that is the owner Safe, a
 *     plain account, or a Safe sharing a signer with the owner Safe; a resumed manager that is not
 *     the plan (it still has its deployer as admin). DRY_RUN deploys nothing;
 *   - the setup: one deployment, one configuration multicall, the read-back, the handover through the
 *     owner Safe, the post-check, the record; a second run refuses;
 *   - operations through operation.js: the owner Safe pauses, unpauses and withdraws accrued fees at
 *     once; the guardian Safe pauses and is refused an unpause; a delayed change refuses to run early,
 *     runs after 3 hours, and only once; the guardian cancels a pending upgrade; the guardian cannot
 *     cancel its own removal, which runs after the delay and leaves it unable to pause;
 *   - the operator, the fee receiver and the market data the Diamond serves are unchanged.
 * The Diamond's code does not change, so settlement is not rehearsed here (the round-2 rehearsal
 * settles all three paths on this Diamond).
 *
 * Run:  npm run governance:rehearse:sepolia      Needs BASE_SEPOLIA_RPC_ENDPOINT (an archive endpoint).
 * It forks the block before the live handover (PRE_HANDOVER_BLOCK) unless FORK_BLOCK_NUMBER says otherwise:
 * after the handover the setup refuses, as it should.
 * Never sends anything to a live network and writes nothing under deployments/.
 */

const hre = require("hardhat");
const fs = require("fs");
const os = require("os");
const path = require("path");
const plan = require("./lib/access-manager-plan.js");
const { runSetup, refuseMainnet } = require("./setup-access-manager.js");
const { runOperation } = require("./operation.js");
const { BASE_SEPOLIA_DIAMOND } = require("../upgrades/upgrade-scrum521-oracle-reorg-underflow.js");
const { COLLATERALS, impersonate } = require("../upgrades/upgrade-scrum559-market-orders.js");

const { network } = hre;
const Z = ethers.constants.AddressZero;
const H0 = ethers.constants.HashZero;
const BASE_SEPOLIA_CHAIN_ID = 84532;
const SAFE_PROXY_FACTORY = "0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67"; // Safe 1.4.1
const SAFE_L2_SINGLETON = "0x29fcB43b46531BcA003ddC8FCB67FFE91900C762"; // the owner Safe's singleton
const FALLBACK_HANDLER = "0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99";
const SAFE_ABI = [
  "function setup(address[],uint256,address,bytes,address,address,uint256,address)",
  "function getOwners() view returns (address[])",
  "function getThreshold() view returns (uint256)",
  "function VERSION() view returns (string)",
  "function nonce() view returns (uint256)",
  "function getTransactionHash(address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,uint256) view returns (bytes32)",
  "function approveHash(bytes32)",
  "function execTransaction(address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,bytes) payable returns (bool)",
];
const FACTORY_ABI = ["function createProxyWithNonce(address,bytes,uint256) returns (address)", "event ProxyCreation(address indexed proxy, address singleton)"];
const DIAMOND_ABI = [
  "function owner() view returns (address)",
  "function isTradingPaused() view returns (bool)",
  "function getMaxOracleStaleness() view returns (uint32)",
  "function getOperator() view returns (address)",
  "function getFees() view returns (address feeReceiver, uint16 resolutionFeeBps)",
  "function getAccruedFees(address) view returns (uint256)",
];
const EXECUTION_SUCCESS = ethers.utils.id("ExecutionSuccess(bytes32,uint256)");
const MULTISEND_CALL_ONLY = "0x9641d764fc13c8B624c04430C7356C1C7C8102e2"; // Safe 1.4.1
const HOUR = 3600;
// The live AccessManager was deployed at block 75653113 (deployments/baseSepolia/scrum492-access-manager-*.json).
const PRE_HANDOVER_BLOCK = 75653100;

let passed = 0;
const failed = [];
function check(ok, msg) {
  if (ok) passed++;
  else failed.push(msg);
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${msg}`);
}
const section = (title) => console.log(`\n=== ${title} ===`);

/** Null when `fn` refuses with `needle` in its message, otherwise what happened instead. */
async function refusal(fn, needle) {
  try {
    await fn();
    return "did not refuse";
  } catch (e) {
    const text = String(e.message || e);
    return text.includes(needle) ? null : `refused for another reason: ${text.slice(0, 300)}`;
  }
}

/** Fork Base Sepolia at FORK_BLOCK_NUMBER, else at `defaultBlock`, else 10 blocks behind its tip. */
async function forkBaseSepolia(defaultBlock) {
  const rpc = process.env.BASE_SEPOLIA_RPC_ENDPOINT;
  if (!rpc) throw new Error("BASE_SEPOLIA_RPC_ENDPOINT is required to fork Base Sepolia");
  const live = new ethers.providers.StaticJsonRpcProvider(rpc);
  const { chainId } = await live.getNetwork();
  if (chainId !== BASE_SEPOLIA_CHAIN_ID) throw new Error(`BASE_SEPOLIA_RPC_ENDPOINT serves chain ${chainId}`);
  const blockNumber = process.env.FORK_BLOCK_NUMBER ? Number(process.env.FORK_BLOCK_NUMBER) : defaultBlock || (await live.getBlockNumber()) - 10;
  await network.provider.request({ method: "hardhat_reset", params: [{ forking: { jsonRpcUrl: rpc, blockNumber } }] });
  const now = Math.floor(Date.now() / 1000);
  if (now > (await ethers.provider.getBlock("latest")).timestamp) await network.provider.send("evm_setNextBlockTimestamp", [now]);
  await network.provider.send("evm_mine");
  return { blockNumber };
}

async function increase(seconds) {
  await network.provider.send("evm_increaseTime", [seconds]);
  await network.provider.send("evm_mine");
}

/** A real Safe 1.4.1 on the fork, the same singleton as the owner Safe. */
async function createSafe(owners, threshold, salt) {
  const [payer] = await ethers.getSigners();
  const initializer = new ethers.utils.Interface(SAFE_ABI).encodeFunctionData("setup", [owners, threshold, Z, "0x", FALLBACK_HANDLER, Z, 0, Z]);
  const factory = new ethers.Contract(SAFE_PROXY_FACTORY, FACTORY_ABI, payer);
  const receipt = await (await factory.createProxyWithNonce(SAFE_L2_SINGLETON, initializer, salt)).wait();
  const ev = receipt.logs.map((l) => { try { return factory.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === "ProxyCreation");
  return ev.args.proxy;
}

/** Several calls as one Safe transaction: a delegatecall to MultiSendCallOnly, as protocol-kit sends a batch. */
function multiSend(transactions) {
  const packed = ethers.utils.hexConcat(transactions.map((t) => ethers.utils.solidityPack(["uint8", "address", "uint256", "uint256", "bytes"], [0, t.to, 0, ethers.utils.hexDataLength(t.data), t.data])));
  return { to: MULTISEND_CALL_ONLY, data: new ethers.utils.Interface(["function multiSend(bytes)"]).encodeFunctionData("multiSend", [packed]), operation: 1 };
}

/** The Safe route on the fork: execTransaction approved by the Safe's own owners, impersonated. */
function forkSafeClient() {
  const safeAt = (address) => new ethers.Contract(address, SAFE_ABI, ethers.provider);
  return {
    preflight: async ({ safeAddress, signer }) => {
      const safe = safeAt(safeAddress);
      const [owners, threshold, nonce, version] = await Promise.all([safe.getOwners(), safe.getThreshold(), safe.nonce(), safe.VERSION()]);
      return { owners, threshold: threshold.toNumber(), nonce: nonce.toNumber(), version, pending: 0, isOwner: owners.some((o) => o.toLowerCase() === signer.toLowerCase()), direct: threshold.toNumber() === 1 };
    },
    proposeAndExecute: async ({ safeAddress, transactions }) => {
      if (!transactions.length) throw new Error("no transactions");
      if (transactions.length > 1 && (await ethers.provider.getCode(MULTISEND_CALL_ONLY)) === "0x") throw new Error(`No MultiSendCallOnly at ${MULTISEND_CALL_ONLY}`);
      const { to, data, operation } = transactions.length === 1 ? { ...transactions[0], operation: 0 } : multiSend(transactions);
      const safe = safeAt(safeAddress);
      const safeTxHash = await safe.getTransactionHash(to, 0, data, operation, 0, 0, 0, Z, Z, await safe.nonce());
      const threshold = (await safe.getThreshold()).toNumber();
      const signers = [...(await safe.getOwners())].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1)).slice(0, threshold);
      for (const owner of signers) await (await safe.connect(await impersonate(owner)).approveHash(safeTxHash)).wait();
      const signatures = ethers.utils.hexConcat(signers.flatMap((owner) => [ethers.utils.hexZeroPad(owner, 32), H0, "0x01"]));
      const [relayer] = await ethers.getSigners();
      const receipt = await (await safe.connect(relayer).execTransaction(to, 0, data, operation, 0, 0, 0, Z, Z, signatures, { gasLimit: 6_000_000 })).wait();
      if (!receipt.logs.some((l) => l.address.toLowerCase() === safeAddress.toLowerCase() && l.topics[0] === EXECUTION_SUCCESS)) throw new Error(`No ExecutionSuccess from Safe ${safeAddress}: the inner call reverted`);
      return { safeTxHash, executionTxHash: receipt.transactionHash, blockNumber: receipt.blockNumber };
    },
  };
}

async function main() {
  if (network.name !== "hardhat") throw new Error(`Run on the in-process hardhat network (the script forks Base Sepolia itself), not "${network.name}"`);
  for (const k of ["DRY_RUN", "SKIP_VERIFY", "DIAMOND_ADDRESS", "GUARDIAN_SAFE", "MANAGER_ADDRESS", "MANAGER_DEPLOY_BLOCK", "ALLOW_SHARED_GUARDIAN_SIGNERS", "ACTION", "FN", "ARGS", "OPERATION_ID", "CALLER", "SAFE_ADDRESS"]) delete process.env[k];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "scrum492-governance-"));
  const ledgerFile = path.join(tmp, "governance-operations.json");

  const fork = await forkBaseSepolia(PRE_HANDOVER_BLOCK);
  const d = BASE_SEPOLIA_DIAMOND;
  const diamond = new ethers.Contract(d, DIAMOND_ABI, ethers.provider);
  const ownerSafe = await diamond.owner();
  const safe = new ethers.Contract(ownerSafe, SAFE_ABI, ethers.provider);
  const ownerSigners = await safe.getOwners();
  const deployer = await impersonate(ownerSigners[0]);
  const client = forkSafeClient();
  const operatorBefore = await diamond.getOperator();
  const [feeReceiver] = await diamond.getFees();
  const stalenessBefore = await diamond.getMaxOracleStaleness();
  const token = COLLATERALS.mUSDT;
  const accruedBefore = await diamond.getAccruedFees(token);
  console.log(`Fork of Base Sepolia at block ${fork.blockNumber}; Diamond ${d}`);
  console.log(`Owner Safe ${ownerSafe}: ${(await safe.getThreshold()).toString()}-of-${ownerSigners.length} v${await safe.VERSION()}, ${ownerSigners.join(", ")}`);

  const guardianOwners = [ethers.Wallet.createRandom().address, ethers.Wallet.createRandom().address];
  const guardianSafe = await createSafe(guardianOwners, 1, 492);
  const sharedSafe = await createSafe([ownerSigners[0], guardianOwners[0]], 1, 493);
  console.log(`Guardian Safe ${guardianSafe} (1-of-2 Safe 1.4.1, created on the fork)`);
  const base = { signer: deployer, diamond: d, ownerSafe, guardianSafe, safeClient: client, recordDir: tmp, skipVerify: true };

  section("Refusals, before anything is sent");
  check((await refusal(async () => refuseMainnet({ name: "base" }), "Refusing Base mainnet")) === null, "Base mainnet is refused by network name");
  check((await refusal(async () => refuseMainnet({ name: "x", chainId: 8453 }), "Refusing Base mainnet")) === null, "Base mainnet is refused by chain ID");
  check((await refusal(() => runSetup({ ...base, guardianSafe: ownerSafe }), "is the owner Safe")) === null, "a guardian that is the owner Safe is refused");
  check((await refusal(() => runSetup({ ...base, guardianSafe: guardianOwners[0] }), "has no code")) === null, "a guardian that is a plain account is refused");
  check((await refusal(() => runSetup({ ...base, guardianSafe: sharedSafe }), "shares signer")) === null, "a guardian Safe sharing a signer with the owner Safe is refused");
  const dry = await runSetup({ ...base, dryRun: true });
  check(dry.dryRun === true && (await diamond.owner()) === ownerSafe, "DRY_RUN deploys nothing and leaves the owner");
  check(fs.readdirSync(tmp).length === 0, "DRY_RUN writes no record");
  // A manager deployed but never configured still has its deployer as admin: resuming with it refuses.
  const stray = await plan.managerFactory(deployer).deploy(await deployer.getAddress());
  const strayReceipt = await stray.deployTransaction.wait();
  check((await refusal(() => runSetup({ ...base, managerAddress: stray.address, managerDeployBlock: strayReceipt.blockNumber }), "ownership NOT handed over")) === null, "a resumed manager that is not the plan is refused");
  check((await diamond.owner()) === ownerSafe, "after the refusals the owner Safe still owns the Diamond");
  for (const f of fs.readdirSync(tmp)) fs.unlinkSync(path.join(tmp, f)); // the stray's record, written with its problems

  section("Setup");
  const result = await runSetup(base);
  const record = JSON.parse(fs.readFileSync(result.record, "utf8"));
  const manager = plan.managerAt(result.manager, ethers.provider);
  check((await diamond.owner()) === result.manager, "the Diamond's owner is the manager");
  check(record.readBack.passed === true && record.postCheck.passed === true, "the record says the read-back and the post-check passed");
  check(record.delaySeconds === 3 * HOUR && record.diamondFunctions.length === 22, "the record holds the 3-hour delay and the 22 functions");
  check(record.handover.txHash === result.handover.executionTxHash && Boolean(record.configureTxHash), "the record holds the configuration and handover transactions");
  check((await manager.hasRole(plan.ADMIN_ROLE, await deployer.getAddress()))[0] === false, "the deployer is no longer admin");
  check((await refusal(() => runSetup(base), "Already handed over")) === null, "a second run refuses");

  const op = (o) => runOperation({ managerAddress: result.manager, diamond: d, safeClient: client, ledgerFile, ...o });
  section("Immediate actions");
  await op({ action: "call", fn: "pauseTrading", args: [], safeAddress: ownerSafe });
  check((await diamond.isTradingPaused()) === true, "the owner Safe pauses trading at once");
  await op({ action: "call", fn: "unpauseTrading", args: [], safeAddress: ownerSafe });
  check((await diamond.isTradingPaused()) === false, "the owner Safe unpauses at once");
  await op({ action: "call", fn: "pauseTrading", args: [], safeAddress: guardianSafe });
  check((await diamond.isTradingPaused()) === true, "the guardian Safe pauses trading at once");
  check((await refusal(() => op({ action: "call", fn: "unpauseTrading", args: [], safeAddress: guardianSafe }), "is not immediate")) === null, "the guardian Safe is refused an unpause");
  await op({ action: "call", fn: "unpauseTrading", args: [], safeAddress: ownerSafe });
  const usdt = new ethers.Contract(token, ["function balanceOf(address) view returns (uint256)"], ethers.provider);
  const receiverBefore = await usdt.balanceOf(feeReceiver);
  if (accruedBefore.gt(0)) {
    await op({ action: "call", fn: "withdrawFees", args: [token, ethers.constants.MaxUint256.toString()], safeAddress: ownerSafe });
    check((await usdt.balanceOf(feeReceiver)).sub(receiverBefore).eq(accruedBefore) && (await diamond.getAccruedFees(token)).eq(0), `withdrawFees runs at once and pays ${accruedBefore} to the fee receiver`);
  } else console.log("  (no accrued mUSDT fees at this block: withdrawFees not exercised)");

  section("A delayed change");
  const scheduled = await op({ action: "schedule", fn: "setMaxOracleStaleness", args: [1800], safeAddress: ownerSafe });
  const ledger = () => JSON.parse(fs.readFileSync(ledgerFile, "utf8")).operations;
  check(ledger().some((x) => x.operationId === scheduled.operationId && x.state === "scheduled"), "the schedule is in the ledger with its time");
  check((await refusal(() => op({ action: "execute", operationId: scheduled.operationId, safeAddress: ownerSafe }), "becomes executable at")) === null, "executing it early is refused");
  check((await refusal(() => op({ action: "call", fn: "setMaxOracleStaleness", args: [1800], safeAddress: ownerSafe }), "is not immediate")) === null, "calling it at once is refused");
  await increase(3 * HOUR - 60);
  check((await refusal(() => op({ action: "execute", operationId: scheduled.operationId, safeAddress: ownerSafe }), "becomes executable at")) === null, "a minute before the delay ends it is still refused");
  await increase(60);
  await op({ action: "execute", operationId: scheduled.operationId, safeAddress: ownerSafe });
  check((await diamond.getMaxOracleStaleness()) === 1800, `after 3 hours it runs: staleness ${stalenessBefore} → 1800`);
  check(ledger().find((x) => x.operationId === scheduled.operationId).state === "executed", "the ledger marks it executed");
  check((await refusal(() => op({ action: "execute", operationId: scheduled.operationId, safeAddress: ownerSafe }), "is not scheduled")) === null, "it cannot run twice");

  section("The guardian");
  const cut = await op({ action: "schedule", fn: "diamondCut", args: [[], Z, "0x"], safeAddress: ownerSafe });
  await op({ action: "cancel", operationId: cut.operationId, safeAddress: guardianSafe });
  check(ledger().find((x) => x.operationId === cut.operationId).state === "cancelled", "the guardian Safe cancels a pending upgrade");
  await increase(3 * HOUR);
  check((await refusal(() => op({ action: "execute", operationId: cut.operationId, safeAddress: ownerSafe }), "is not scheduled")) === null, "the cancelled upgrade cannot run");
  const grant = await op({ action: "schedule", fn: "manager.grantRole", args: [plan.ROLE.IMMEDIATE, guardianOwners[1], 0], safeAddress: ownerSafe });
  await op({ action: "cancel", operationId: grant.operationId, safeAddress: guardianSafe });
  check(ledger().find((x) => x.operationId === grant.operationId).state === "cancelled", "the guardian Safe cancels a pending change to the manager's own settings");
  const revoke = await op({ action: "schedule", fn: "manager.revokeRole", args: [plan.ROLE.GUARDIAN, guardianSafe], safeAddress: ownerSafe });
  check((await refusal(() => op({ action: "cancel", operationId: revoke.operationId, safeAddress: guardianSafe }), "AccessManagerUnauthorizedCancel")) === null, "the guardian Safe cannot cancel its own removal");
  await increase(3 * HOUR);
  await op({ action: "execute", operationId: revoke.operationId, safeAddress: ownerSafe });
  check((await manager.hasRole(plan.ROLE.GUARDIAN, guardianSafe))[0] === false, "after the delay the owner Safe removes the guardian");
  check((await refusal(() => op({ action: "call", fn: "pauseTrading", args: [], safeAddress: guardianSafe }), "is not immediate")) === null, "the removed guardian can no longer pause");
  const status = await op({ action: "status" });
  check(status.rows.length === 4, "status lists the four scheduled calls");

  section("Unchanged");
  check((await diamond.getOperator()) === operatorBefore, "the operator is unchanged");
  check((await diamond.getFees())[0] === feeReceiver, "the fee receiver is unchanged");
  check((await diamond.isTradingPaused()) === false, "trading is not paused");

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n${passed} PASS, ${failed.length} FAIL`);
  if (failed.length) {
    failed.forEach((f) => console.log(`  FAIL ${f}`));
    process.exitCode = 1;
  }
}

module.exports = { forkBaseSepolia, forkSafeClient, increase, refusal, SAFE_ABI };

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
}
