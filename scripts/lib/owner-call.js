/**
 * Owner-only calls to the Diamond from the admin scripts, sent the way the Diamond's owner can take them
 * (SCRUM-492, CertiK DOE-01 / DOE-14). The owner decides the route:
 *
 *   - the signer's own account (a local hardhat chain): a plain transaction;
 *   - a Safe (Base mainnet today): one Safe transaction to the Diamond, through proposeAndExecute;
 *   - the AccessManager (Base Sepolia since the round-2 handover): the Safe that holds the roles calls
 *     the manager. A function the plan runs at once (pause, unpause, cancelCondition, removeMarketMaker,
 *     removeCollateralToken, withdrawFees) is executed through manager.execute. A delayed function is
 *     scheduled on the first run and executed by a later run once its delay is over; in between the
 *     call comes back "waiting" with the time it becomes executable. Scheduled calls go into the same
 *     ledger as scripts/governance/operation.js (deployments/<network>/governance-operations.json), so
 *     `ACTION=status` there lists them and the guardian Safe can cancel them with operation.js.
 *
 * Every Safe or manager call is simulated from the Safe first, and a call about to be scheduled is
 * also simulated from the manager as if it ran now; nothing is sent if any would revert. The calls of
 * one batch are simulated one by one against the current state, so they must not depend on each
 * other. All the ready calls of a batch go into one Safe transaction: one signing round.
 *
 * Environment: PRIVATE_KEY (a signer of the Safe), the network's RPC variable (BASE_SEPOLIA_RPC_ENDPOINT
 * or BASE_MAINNET_RPC_ENDPOINT). For the manager route, SAFE_ADDRESS defaults to the owner Safe of the
 * newest deployments/<network>/scrum492-access-manager-*.json. DRY_RUN=true prints the Safe transaction
 * and sends nothing.
 *
 *   const { ownerCalls, reportPending } = require("./lib/owner-call");
 *   const [r] = await ownerCalls({ diamond, calls: [{ fn: "addMarketMaker", args: [mm] }] });
 *   if (r.status !== "done") return reportPending([r]);
 */

const hre = require("hardhat");
const path = require("path");
const { proposeAndExecute } = require("./safe-multisend");

const op = require("../governance/operation.js");
const { simulate, refuseMainnet } = require("../governance/setup-access-manager.js");
const { NETWORKS } = require("../upgrades/upgrade-scrum521-oracle-reorg-underflow.js");

const { ethers } = hre;
// The part of OpenZeppelin's IAccessManager (5.3.0) these calls use, with its errors for the
// simulation's reasons. Written out so the admin scripts do not need the governance build.
const MANAGER_ABI = [
  "function canCall(address caller, address target, bytes4 selector) view returns (bool immediate, uint32 delay)",
  "function hashOperation(address caller, address target, bytes data) view returns (bytes32)",
  "function getSchedule(bytes32 id) view returns (uint48)",
  "function getNonce(bytes32 id) view returns (uint32)",
  "function expiration() view returns (uint32)",
  "function minSetback() view returns (uint32)",
  "function schedule(address target, bytes data, uint48 when) returns (bytes32 operationId, uint32 nonce)",
  "function execute(address target, bytes data) payable returns (uint32)",
  "event OperationScheduled(bytes32 indexed operationId, uint32 indexed nonce, uint48 schedule, address caller, address target, bytes data)",
  "event OperationExecuted(bytes32 indexed operationId, uint32 indexed nonce)",
  "error AccessManagerAlreadyScheduled(bytes32 operationId)",
  "error AccessManagerNotScheduled(bytes32 operationId)",
  "error AccessManagerNotReady(bytes32 operationId)",
  "error AccessManagerExpired(bytes32 operationId)",
  "error AccessManagerUnauthorizedAccount(address msgsender, uint64 roleId)",
  "error AccessManagerUnauthorizedCall(address caller, address target, bytes4 selector)",
  "error FailedCall()",
];
const SAFE_PROBE_ABI = ["function getThreshold() view returns (uint256)"];
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

async function answers(address, abi, fn) {
  try {
    await new ethers.Contract(address, abi, ethers.provider)[fn]();
    return true;
  } catch {
    return false;
  }
}

// An EIP-7702 account carries a delegation designator, 0xef0100 and the delegate's address, as its code.
const isDelegatedAccount = (code) => /^0xef0100[0-9a-f]{40}$/i.test(code);

/** What owns the Diamond: "account" (the signer itself or another account), "manager", "safe" or "contract". */
async function ownerKind(owner) {
  const code = await ethers.provider.getCode(owner);
  if (code === "0x" || isDelegatedAccount(code)) return "account";
  if ((await answers(owner, MANAGER_ABI, "expiration")) && (await answers(owner, MANAGER_ABI, "minSetback"))) return "manager";
  if (await answers(owner, SAFE_PROBE_ABI, "getThreshold")) return "safe";
  return "contract";
}

function rpcUrlFor(networkName) {
  const rpcEnv = NETWORKS?.[networkName]?.rpcEnv;
  if (!rpcEnv) throw new Error(`No RPC variable for network "${networkName}": the Safe route runs on baseSepolia or base`);
  if (!process.env[rpcEnv]) throw new Error(`${rpcEnv} is not set`);
  return process.env[rpcEnv];
}

async function errorInterfaces(extra = []) {
  const errors = new ethers.utils.Interface((await hre.artifacts.readArtifact("contracts/libraries/Errors.sol:Errors")).abi);
  return [...extra, errors];
}

/** Each call as calldata and a readable name. `iface` defaults to the merged Diamond ABI. */
function encodeCalls(calls) {
  const iface = op.diamondInterface();
  return calls.map((c) => {
    const fragment = (c.iface || iface).getFunction(c.fn);
    const data = (c.iface || iface).encodeFunctionData(fragment, c.args || []);
    return { ...c, args: c.args || [], data, selector: data.slice(0, 10), signature: fragment.format() };
  });
}

async function simulateAll(from, txs, interfaces) {
  const problems = [];
  for (const tx of txs) {
    const result = await simulate({ from, to: tx.to, data: tx.data, interfaces });
    if (result !== "OK") problems.push(`${tx.label}: ${result}`);
  }
  if (problems.length) throw new Error(`Nothing was sent; these would revert from ${from}:\n  ${problems.join("\n  ")}`);
}

async function sendThroughSafe({ safeAddress, txs, label, safeClient }) {
  const chainId = Number((await ethers.provider.getNetwork()).chainId);
  const client = safeClient || { proposeAndExecute };
  const executed = await client.proposeAndExecute({
    safeAddress,
    chainId,
    rpcUrl: safeClient ? undefined : rpcUrlFor(hre.network.name),
    signerKey: process.env.PRIVATE_KEY,
    transactions: txs.map(({ to, data }) => ({ to, data })),
    label,
  });
  // waitForTransaction, not getTransactionReceipt: a public RPC's replicas lag the execution by a moment.
  const receipt = await ethers.provider.waitForTransaction(executed.executionTxHash, 1, 5 * 60 * 1000);
  return { executed, receipt };
}

function printPlan(route, from, txs) {
  console.log(`  Owner route: ${route}${from ? ` (from ${from})` : ""}`);
  for (const tx of txs) {
    console.log(`    ${tx.label}`);
    console.log(`      to:   ${tx.to}`);
    console.log(`      data: ${tx.data}`);
  }
}

/**
 * Send owner-only calls to the Diamond. `calls`: [{ fn, args, iface?, allowDirect? }] — allowDirect
 * sends the call from the signer when the signer may make it (cancelCondition by the condition's
 * creator). Returns one result per call: { fn, args, status, route, txHash, receipt, operationId,
 * executableAt }, status "done", "scheduled" or "waiting" (or "dry-run").
 *
 * `opts` (for a fork check): { signer, safeAddress, safeClient, ledgerFile, dryRun, label }.
 */
async function ownerCalls({ diamond, calls, label, ...opts }) {
  if (!calls?.length) return [];
  const signer = opts.signer || (await ethers.getSigners())[0];
  const signerAddress = await signer.getAddress();
  const dryRun = opts.dryRun ?? process.env.DRY_RUN === "true";
  const owner = await new ethers.Contract(diamond, ["function owner() view returns (address)"], ethers.provider).owner();
  const encoded = encodeCalls(calls);
  const interfaces = await errorInterfaces([op.diamondInterface()]);
  const results = encoded.map((c) => ({ fn: c.fn, args: c.args, status: null, route: null }));
  const tag = label || encoded.map((c) => c.fn).join(" + ");

  // The signer's own transactions: the signer is the owner, or may make this call itself.
  const direct = [];
  for (const [i, c] of encoded.entries()) {
    const mayDirect = same(owner, signerAddress) || (c.allowDirect && (await simulate({ from: signerAddress, to: diamond, data: c.data, interfaces })) === "OK");
    if (mayDirect) direct.push(i);
  }
  const rest = encoded.map((c, i) => ({ c, i })).filter(({ i }) => !direct.includes(i));
  // Refuse a call nobody here can make before sending anything else.
  const kind = rest.length ? await ownerKind(owner) : null;
  if (kind === "account" || kind === "contract") {
    throw new Error(`The Diamond's owner ${owner} is ${kind === "account" ? "an account that is not this signer" : "a contract that is neither a Safe nor an AccessManager"}; ${signerAddress} cannot make ${rest.map(({ c }) => c.fn).join(", ")}`);
  }
  for (const i of direct) {
    const c = encoded[i];
    const r = results[i];
    r.route = same(owner, signerAddress) ? "owner account" : "signer (allowed directly)";
    if (dryRun) {
      printPlan(r.route, signerAddress, [{ label: c.signature, to: diamond, data: c.data }]);
      r.status = "dry-run";
      continue;
    }
    const tx = await signer.sendTransaction({ to: diamond, data: c.data });
    r.receipt = await tx.wait();
    r.txHash = tx.hash;
    r.status = "done";
    console.log(`  ✅ ${c.fn} sent directly: ${tx.hash} (block ${r.receipt.blockNumber})`);
  }
  if (!rest.length) return results;

  if (kind === "safe") {
    const txs = rest.map(({ c }) => ({ label: c.signature, to: diamond, data: c.data }));
    await simulateAll(owner, txs, interfaces);
    printPlan("owner Safe", owner, txs);
    if (dryRun) {
      for (const { i } of rest) Object.assign(results[i], { route: "owner Safe", status: "dry-run" });
      return results;
    }
    const { executed, receipt } = await sendThroughSafe({ safeAddress: owner, txs, label: tag, safeClient: opts.safeClient });
    for (const { i } of rest) Object.assign(results[i], { route: "owner Safe", status: "done", txHash: executed.executionTxHash, receipt });
    return results;
  }

  // The AccessManager owns the Diamond.
  const { name: networkName } = hre.network;
  const chainId = Number((await ethers.provider.getNetwork()).chainId);
  refuseMainnet({ name: networkName, chainId, diamond });
  const dir = path.join(hre.config.paths.root, "deployments", networkName);
  const record = op.latestSetupRecord(dir);
  const manager = new ethers.Contract(owner, MANAGER_ABI, ethers.provider);
  const safeSource = opts.safeAddress || process.env.SAFE_ADDRESS || (record && same(record.manager, owner) ? record.ownerSafe.address : null);
  if (!safeSource) throw new Error(`The manager ${owner} owns the Diamond: set SAFE_ADDRESS to the Safe that holds its roles (no setup record for it under ${dir})`);
  const safeAddress = ethers.utils.getAddress(safeSource);
  const ledgerFile = opts.ledgerFile || path.join(dir, "governance-operations.json");
  const now = (await ethers.provider.getBlock("latest")).timestamp;
  const managerTxs = [];
  for (const { c, i } of rest) {
    const r = results[i];
    r.route = "AccessManager";
    const [immediate, delay] = await manager.canCall(safeAddress, diamond, c.selector);
    const operationId = await manager.hashOperation(safeAddress, diamond, c.data);
    r.operationId = operationId;
    if (immediate) {
      managerTxs.push({ i, action: "call", label: `execute ${c.signature}`, to: owner, data: manager.interface.encodeFunctionData("execute", [diamond, c.data]) });
      continue;
    }
    if (Number(delay) === 0) throw new Error(`${c.fn} is not allowed for ${safeAddress} through the manager ${owner}`);
    const at = Number(await manager.getSchedule(operationId));
    if (at === 0) {
      managerTxs.push({ i, action: "schedule", label: `schedule ${c.signature} (delay ${Number(delay) / 3600} h)`, to: owner, data: manager.interface.encodeFunctionData("schedule", [diamond, c.data, 0]) });
    } else if (at > now) {
      Object.assign(r, { status: "waiting", executableAt: at });
    } else {
      managerTxs.push({ i, action: "execute", nonce: await manager.getNonce(operationId), label: `execute scheduled ${c.signature}`, to: owner, data: manager.interface.encodeFunctionData("execute", [diamond, c.data]) });
    }
  }
  if (!managerTxs.length) return results;

  // A schedule cannot fail on the call it delays, so check that call too: from the manager, now.
  const managerInterfaces = await errorInterfaces([manager.interface, op.diamondInterface()]);
  await simulateAll(owner, managerTxs.filter((t) => t.action === "schedule").map((t) => ({ label: `${encoded[t.i].signature}, if executed now`, to: diamond, data: encoded[t.i].data })), managerInterfaces);
  await simulateAll(safeAddress, managerTxs, managerInterfaces);
  printPlan(`AccessManager ${owner}`, safeAddress, managerTxs);
  if (dryRun) {
    for (const t of managerTxs) results[t.i].status = "dry-run";
    console.log("  DRY_RUN — nothing sent. In the Safe app: New transaction → Transaction Builder → custom data, to the manager, with the data above.");
    return results;
  }
  const { executed, receipt } = await sendThroughSafe({ safeAddress, txs: managerTxs, label: `SCRUM-492 governance: ${tag}`, safeClient: opts.safeClient });
  const scheduledEvents = receipt.logs
    .filter((l) => same(l.address, owner))
    .map((l) => {
      try {
        return manager.interface.parseLog(l);
      } catch {
        return null; // an event of the manager this ABI does not list
      }
    })
    .filter((e) => e && e.name === "OperationScheduled");
  console.log(`  ✅ sent through the manager: ${executed.executionTxHash} (block ${executed.blockNumber})`);
  const expiration = await manager.expiration();
  const added = [];
  const closed = [];
  for (const t of managerTxs) {
    const c = encoded[t.i];
    const r = results[t.i];
    Object.assign(r, { txHash: executed.executionTxHash, receipt });
    if (t.action === "schedule") {
      const ev = scheduledEvents.find((e) => e.args.operationId === r.operationId);
      if (!ev) throw new Error(`No OperationScheduled for ${c.fn} (${r.operationId}) in ${executed.executionTxHash}`);
      r.status = "scheduled";
      r.executableAt = Number(ev.args.schedule);
      added.push(op.scheduledEntry({ operationId: r.operationId, event: ev, caller: safeAddress, call: { target: diamond, fn: c.fn, signature: c.signature, data: c.data }, args: c.args, executed, expiration }));
    } else {
      r.status = "done";
      if (t.action === "execute") closed.push({ operationId: r.operationId, nonce: t.nonce });
    }
  }
  // The ledger is changed under its lock, as it is now: an entry another run wrote while this one
  // waited for the Safe's signers is kept.
  if (added.length || closed.length) {
    await op.updateLedger(ledgerFile, (ledger) => {
      ledger.operations.push(...added);
      for (const { operationId, nonce } of closed) {
        const entry = op.openEntry(ledger, operationId, nonce);
        if (entry) Object.assign(entry, { state: "executed", executeTx: executed.executionTxHash, executeBy: safeAddress });
      }
    });
  }
  return results;
}

const ownerCall = async ({ diamond, fn, args, ...rest }) => (await ownerCalls({ diamond, calls: [{ fn, args, iface: rest.iface, allowDirect: rest.allowDirect }], ...rest }))[0];

const isDone = (results) => results.every((r) => r.status === "done");

/** Print the calls still waiting for their delay, and when to run the script again. */
function reportPending(results) {
  const pending = results.filter((r) => r.status === "scheduled" || r.status === "waiting");
  if (!pending.length) return;
  const when = Math.max(...pending.map((r) => r.executableAt));
  console.log("\n  ⏳ Waiting for the governance delay:");
  for (const r of pending) {
    console.log(`     ${r.fn}(${JSON.stringify(r.args)})  ${r.status}, executable from ${new Date(r.executableAt * 1000).toISOString()}  (${r.operationId})`);
  }
  console.log(`     Run this script again after ${new Date(when * 1000).toISOString()} to execute ${pending.length === 1 ? "it" : "them"}.`);
  console.log("     The guardian Safe can cancel a scheduled call before then (scripts/governance/operation.js ACTION=cancel).");
}

module.exports = { ownerCalls, ownerCall, ownerKind, isDone, reportPending };
