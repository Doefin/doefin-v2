/* global ethers */
/**
 * SCRUM-492 (CertiK DOE-01, DOE-14) — call an owner-only function of the Diamond once its owner is the
 * AccessManager (setup-access-manager.js). The Diamond refuses these calls from anyone but the manager,
 * so the Safe calls the manager, which forwards the call when the plan allows it
 * (scripts/governance/lib/access-manager-plan.js):
 *
 *   ACTION=call      a function the Safe may run at once (pause, unpause, cancelCondition,
 *                    removeMarketMaker, removeCollateralToken, withdrawFees)
 *   ACTION=schedule  a delayed function: starts its delay, publicly (OperationScheduled)
 *   ACTION=execute   a scheduled call whose delay is over (it expires a week after that)
 *   ACTION=cancel    a scheduled call: by the Safe that scheduled it, or by the guardian Safe
 *   ACTION=status    every call in the ledger, and how long each still waits (the default)
 *
 *   FN=<Diamond function>, or manager.<function> for the manager's own settings (grantRole,
 *   revokeRole, ...). ARGS=<JSON array>. For execute and cancel, OPERATION_ID=<id from the ledger>
 *   instead of FN/ARGS (or FN/ARGS and, for a cancel by the guardian, CALLER=<the Safe that scheduled it>).
 *   SAFE_ADDRESS=<the Safe that sends it>; PRIVATE_KEY must be one of its signers. A 1-of-1 Safe
 *   executes directly; above that the call is proposed through the Safe Transaction Service and the
 *   script waits for the other signers.
 *   MANAGER_ADDRESS defaults to the newest deployments/<network>/scrum492-access-manager-*.json.
 *   DRY_RUN=true prints the Safe transaction (to, data) for the Safe app's Transaction Builder and
 *   sends nothing.
 *
 * Every call is simulated from the Safe first (eth_call): a call the manager or the Diamond would
 * refuse is never proposed. Scheduled calls are kept in deployments/<network>/governance-operations.json
 * with their id, calldata, and the time each becomes executable and expires.
 *
 *   ACTION=schedule FN=setMaxOracleStaleness ARGS='[3600]' npx hardhat run scripts/governance/operation.js --network baseSepolia
 */

const hre = require("hardhat");
const fs = require("fs");
const path = require("path");
const plan = require("./lib/access-manager-plan.js");
const { proposeAndExecute } = require("../lib/safe-multisend");
const { networkConfig } = require("../upgrades/upgrade-scrum521-oracle-reorg-underflow.js");
const { simulate, refuseMainnet } = require("./setup-access-manager.js");

const ACTIONS = ["call", "schedule", "execute", "cancel", "status"];

function diamondInterface() {
  return new ethers.utils.Interface(JSON.parse(fs.readFileSync(path.join(hre.config.paths.root, "mergedDiamondABI.json"), "utf8")));
}

/** The newest setup record of this network: the manager, the Diamond and the two Safes. */
function latestSetupRecord(dir) {
  if (!fs.existsSync(dir)) return null;
  const files = fs.readdirSync(dir).filter((f) => /^scrum492-access-manager-.*\.json$/.test(f)).sort();
  return files.length ? JSON.parse(fs.readFileSync(path.join(dir, files[files.length - 1]), "utf8")) : null;
}

function readLedger(file) {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { operations: [] };
}

function writeLedger(file, ledger) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(ledger, null, 2) + "\n");
}

const iso = (t) => (t ? new Date(Number(t) * 1000).toISOString() : null);

/** The ledger entry of a call the manager has just scheduled (its OperationScheduled event). */
function scheduledEntry({ operationId, event, caller, call, args, executed, expiration }) {
  const at = Number(event.args.schedule);
  return {
    operationId,
    nonce: Number(event.args.nonce),
    caller,
    target: call.target,
    fn: call.fn,
    signature: call.signature,
    args: JSON.parse(JSON.stringify(args)),
    data: call.data,
    state: "scheduled",
    scheduledTx: executed.executionTxHash,
    scheduledBlock: executed.blockNumber,
    executableAt: at,
    executableAtIso: iso(at),
    expiresAtIso: iso(at + Number(expiration)),
  };
}

/**
 * The ledger's open entry for an operation id. hashOperation has no nonce: a rescheduled call keeps its
 * id and the manager counts the attempts (getNonce). With `nonce`, only the current attempt matches, so
 * an earlier attempt's entry, closed or left open by a run outside this tool, is never the one updated.
 */
const openEntry = (ledger, operationId, nonce) =>
  ledger.operations.find((op) => op.operationId.toLowerCase() === operationId.toLowerCase() && op.state === "scheduled" && (nonce === undefined || op.nonce === Number(nonce)));

/**
 * What the manager lets `caller` do with `call`, by its own rules (OpenZeppelin AccessManager 5.3.0,
 * _canCallExtended). For the manager's own functions canCall() reads only the function-role mapping;
 * the manager itself authorises them by fixed admin rules: grantRole and revokeRole need the admin of
 * the role they name, the others ADMIN, with the target's admin delay for updateAuthority,
 * setTargetClosed and setTargetFunctionRole. Returns [immediate, delay] as canCall does.
 */
async function canCallThroughManager(manager, caller, call) {
  if (call.target.toLowerCase() !== manager.address.toLowerCase()) return manager.canCall(caller, call.target, call.selector);
  const { name, args } = manager.interface.parseTransaction({ data: call.data });
  let role;
  let operationDelay = 0;
  let adminRestricted = true;
  if (["labelRole", "setRoleAdmin", "setRoleGuardian", "setGrantDelay", "setTargetAdminDelay"].includes(name)) role = plan.ADMIN_ROLE;
  else if (["updateAuthority", "setTargetClosed", "setTargetFunctionRole"].includes(name)) {
    role = plan.ADMIN_ROLE;
    operationDelay = Number(await manager.getTargetAdminDelay(args[0]));
  } else if (["grantRole", "revokeRole"].includes(name)) role = await manager.getRoleAdmin(args[0]);
  else {
    adminRestricted = false;
    role = await manager.getTargetFunctionRole(manager.address, call.selector);
  }
  if (!adminRestricted && (await manager.isTargetClosed(manager.address))) return [false, 0];
  const [inRole, executionDelay] = await manager.hasRole(role, caller);
  if (!inRole) return [false, 0];
  const delay = Math.max(operationDelay, Number(executionDelay));
  return [delay === 0, delay];
}

/** FN and ARGS as the target, the calldata and a readable name. */
function encodeCall({ fn, args, diamond, manager }) {
  if (!fn) throw new Error("FN is required");
  const onManager = fn.startsWith("manager.");
  const iface = onManager ? manager.interface : diamondInterface();
  const name = onManager ? fn.slice("manager.".length) : fn;
  const fragment = iface.getFunction(name);
  const data = iface.encodeFunctionData(fragment, args);
  return { target: onManager ? manager.address : diamond, data, fn, signature: fragment.format(), selector: data.slice(0, 10) };
}

/**
 * One operation. `opts` (the rehearsal's hook) overrides the environment: { action, fn, args,
 * operationId, caller, safeAddress, managerAddress, diamond, safeClient, ledgerFile, dryRun, now }.
 */
async function runOperation(opts = {}) {
  const env = process.env;
  const cfg = networkConfig();
  const chainId = Number((await ethers.provider.getNetwork()).chainId);
  refuseMainnet({ name: cfg.name, chainId });
  const dir = path.join(hre.config.paths.root, "deployments", cfg.name);
  const setup = latestSetupRecord(dir);
  const managerAddress = opts.managerAddress || env.MANAGER_ADDRESS || setup?.manager;
  if (!managerAddress) throw new Error(`No manager: set MANAGER_ADDRESS (no setup record under ${dir})`);
  const manager = plan.managerAt(managerAddress, ethers.provider);
  const diamond = opts.diamond || env.DIAMOND_ADDRESS || setup?.diamond || cfg.diamond;
  refuseMainnet({ name: cfg.name, chainId, diamond });
  const owner = await new ethers.Contract(diamond, ["function owner() view returns (address)"], ethers.provider).owner();
  if (owner.toLowerCase() !== managerAddress.toLowerCase()) throw new Error(`The Diamond's owner is ${owner}, not the manager ${managerAddress}`);
  const ledgerFile = opts.ledgerFile || path.join(dir, "governance-operations.json");
  const ledger = readLedger(ledgerFile);
  const action = (opts.action || env.ACTION || "status").toLowerCase();
  if (!ACTIONS.includes(action)) throw new Error(`ACTION must be one of ${ACTIONS.join(", ")}`);
  const now = opts.now || (await ethers.provider.getBlock("latest")).timestamp;

  if (action === "status") {
    console.log(`Manager ${managerAddress}, Diamond ${diamond}, ${ledger.operations.length} scheduled call(s) in ${path.relative(hre.config.paths.root, ledgerFile)}`);
    const rows = [];
    for (const op of ledger.operations) {
      const at = Number(await manager.getSchedule(op.operationId));
      let state = op.state;
      if (state === "scheduled") state = at === 0 ? "expired or done outside this tool" : at > now ? `waiting, ${((at - now) / 3600).toFixed(2)} h left` : `executable until ${iso(at + Number(await manager.expiration()))}`;
      rows.push({ id: op.operationId.slice(0, 10), fn: op.fn, args: JSON.stringify(op.args), state, executableAt: op.executableAtIso });
      console.log(`  ${op.operationId}  ${op.fn}(${JSON.stringify(op.args)})  ${state}`);
    }
    return { rows };
  }

  const safeAddress = ethers.utils.getAddress(opts.safeAddress || env.SAFE_ADDRESS || "");
  let call;
  let entry;
  let known; // the ledger entry OPERATION_ID names: the call and its caller come from it
  if (action === "execute" || action === "cancel") {
    const id = opts.operationId || env.OPERATION_ID;
    if (id) {
      const matching = ledger.operations.filter((op) => op.operationId.toLowerCase() === id.toLowerCase());
      if (!matching.length) throw new Error(`Operation ${id} is not in the ledger`);
      // Every attempt of a rescheduled call has the same calldata; prefer the open one.
      known = openEntry(ledger, id) || matching[matching.length - 1];
      call = { target: known.target, data: known.data, fn: known.fn, signature: known.signature, selector: known.data.slice(0, 10) };
    } else {
      call = encodeCall({ fn: opts.fn || env.FN, args: opts.args || JSON.parse(env.ARGS || "[]"), diamond, manager });
    }
  } else {
    call = encodeCall({ fn: opts.fn || env.FN, args: opts.args || JSON.parse(env.ARGS || "[]"), diamond, manager });
  }

  const [immediate, wait] = await canCallThroughManager(manager, safeAddress, call);
  // cancel names the Safe that scheduled the call; the ledger knows it, CALLER says it otherwise.
  const caller = ethers.utils.getAddress(known?.caller || opts.caller || env.CALLER || safeAddress);
  const operationId = await manager.hashOperation(caller, call.target, call.data);
  // An execute or cancel closes the ledger entry of the call's current attempt, however it was named.
  if (action === "execute" || action === "cancel") entry = openEntry(ledger, operationId, await manager.getNonce(operationId));
  let managerData;
  if (action === "call") {
    if (!immediate) throw new Error(`${call.fn} is not immediate for ${safeAddress} (delay ${wait} s): use ACTION=schedule`);
    managerData = manager.interface.encodeFunctionData("execute", [call.target, call.data]);
  } else if (action === "schedule") {
    if (immediate || Number(wait) === 0) throw new Error(`${call.fn} is ${immediate ? "immediate: use ACTION=call" : `not allowed for ${safeAddress}`}`);
    managerData = manager.interface.encodeFunctionData("schedule", [call.target, call.data, 0]);
  } else if (action === "execute") {
    const at = Number(await manager.getSchedule(operationId));
    if (at === 0) throw new Error(`${operationId} is not scheduled (never, done, cancelled or expired)`);
    if (at > now) throw new Error(`${operationId} becomes executable at ${iso(at)}, in ${((at - now) / 3600).toFixed(2)} h`);
    managerData = manager.interface.encodeFunctionData("execute", [call.target, call.data]);
  } else {
    if (Number(await manager.getSchedule(operationId)) === 0) throw new Error(`${operationId} is not scheduled`);
    managerData = manager.interface.encodeFunctionData("cancel", [caller, call.target, call.data]);
  }

  const errors = new ethers.utils.Interface((await hre.artifacts.readArtifact("contracts/libraries/Errors.sol:Errors")).abi);
  const simulated = await simulate({ from: safeAddress, to: managerAddress, data: managerData, interfaces: [manager.interface, errors] });
  console.log(`  ${action} ${call.signature} on ${call.target}`);
  console.log(`    inner calldata:  ${call.data}`);
  console.log(`    Safe ${safeAddress} → manager ${managerAddress}`);
  console.log(`    Safe tx data:    ${managerData}`);
  console.log(`    operation id:    ${operationId}`);
  console.log(`    simulated:       ${simulated}`);
  if (simulated !== "OK") throw new Error(`The ${action} would revert (${simulated}); nothing was proposed`);
  if (opts.dryRun ?? env.DRY_RUN === "true") {
    console.log("DRY_RUN — nothing sent. In the Safe app: New transaction → Transaction Builder → custom data, to the manager, with the data above.");
    return { dryRun: true, operationId, managerData };
  }

  const client = opts.safeClient || { proposeAndExecute };
  const executed = await client.proposeAndExecute({
    safeAddress,
    chainId,
    rpcUrl: env[cfg.rpcEnv],
    signerKey: env.PRIVATE_KEY,
    transactions: [{ to: managerAddress, data: managerData }],
    label: `SCRUM-492 governance: ${action} ${call.fn}`,
  });

  // Read the ledger again: another run may have written it while this one waited for the Safe's
  // signers. Only this run's change is applied to what is there now.
  const latest = readLedger(ledgerFile);
  if (action === "schedule") {
    const receipt = await ethers.provider.getTransactionReceipt(executed.executionTxHash);
    const ev = receipt.logs.filter((l) => l.address.toLowerCase() === managerAddress.toLowerCase()).map((l) => manager.interface.parseLog(l)).find((e) => e.name === "OperationScheduled");
    if (!ev || ev.args.operationId !== operationId) throw new Error(`No OperationScheduled for ${operationId} in ${executed.executionTxHash}`);
    const at = Number(ev.args.schedule);
    latest.operations.push(scheduledEntry({ operationId, event: ev, caller: safeAddress, call, args: opts.args || JSON.parse(env.ARGS || "[]"), executed, expiration: await manager.expiration() }));
    console.log(`  ✅ scheduled ${operationId}: executable from ${iso(at)}`);
  } else if (entry) {
    const current = openEntry(latest, operationId, entry.nonce);
    if (current) Object.assign(current, { state: action === "execute" ? "executed" : "cancelled", [`${action}Tx`]: executed.executionTxHash, [`${action}By`]: safeAddress });
  }
  if (action !== "call") writeLedger(ledgerFile, latest);
  console.log(`  ✅ ${action} sent: ${executed.executionTxHash} (block ${executed.blockNumber})`);
  return { operationId, executed, managerData };
}

module.exports = { runOperation, encodeCall, latestSetupRecord, diamondInterface, readLedger, writeLedger, scheduledEntry, openEntry, canCallThroughManager, iso };

if (require.main === module) {
  runOperation()
    .then(() => process.exit(0))
    .catch((e) => {
      console.error(`\n❌ ${e.message}`);
      process.exit(1);
    });
}
