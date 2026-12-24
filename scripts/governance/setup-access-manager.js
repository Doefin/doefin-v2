/* global ethers */
/**
 * SCRUM-492 (CertiK DOE-01, DOE-14) — put the Base Sepolia Diamond's owner-only functions behind an
 * OpenZeppelin AccessManager: changes wait a public delay, stop actions stay immediate, and a separate
 * guardian Safe can pause trading and cancel any pending change. The plan (roles, delays, which
 * function needs which role, and why) is scripts/governance/lib/access-manager-plan.js. The Diamond's
 * code does not change.
 *
 * In order, and nothing else:
 *   1. Pre-flight, sends nothing. The Diamond's owner is the owner Safe; the guardian is a different
 *      Safe with no signer in common with it; the functions this build gates on the owner are exactly
 *      the plan's, and the Diamond routes each; both builds are clean. Prints the plan.
 *   2. Deploys AccessManager(deployer) from the governance build (hardhat.governance.config.js), and
 *      configures it in one multicall from the deployer, whose last call gives up the deployer's
 *      admin role.
 *   3. Reads every role, delay, guardian and function role back, and the logs of both transactions,
 *      against the plan. Any difference stops the script: the record says what differed, and
 *      ownership does not move.
 *   4. Verifies AccessManager on Basescan (SKIP_VERIFY=true skips it).
 *   5. Reads the manager's logs since step 2 again (nothing may have changed), then the owner Safe
 *      calls diamond.transferOwnership(manager). A 1-of-1 Safe signs and executes directly; above a
 *      threshold of 1 the script proposes through the Safe Transaction Service and waits for the other
 *      signers.
 *   6. Post-check: owner() is the manager, and simulated calls (eth_call, nothing sent) behave as the
 *      plan says: the owner Safe can no longer call the Diamond directly, its stop actions run through
 *      the manager at once, a delayed change refuses to run unscheduled, the guardian can pause and
 *      nothing else, the deployer can do nothing.
 * The record is deployments/<network>/scrum492-access-manager-<time>.json, written after step 3 and
 * updated after steps 5 and 6.
 *
 * Ownership transfer is one step (OwnershipFacet), so a wrong address would lose the Diamond: the
 * script hands over only to a manager it deployed and read back in the same run, or to MANAGER_ADDRESS
 * that passes the same read-back.
 *
 * Base mainnet is refused by network name, chain ID and Diamond address. It still lacks the SCRUM-214
 * and CertiK cuts, which should land before its owner starts waiting 7 days for each change.
 *
 * RUNBOOK
 *   1. Create the guardian Safe in the Safe app on Base Sepolia: its own signers (none of the owner
 *      Safe's), threshold 1 is usual. In .env: GUARDIAN_SAFE=<it>, SAFE_ADDRESS=<owner Safe>,
 *      PRIVATE_KEY (an owner of SAFE_ADDRESS: it deploys, pays and proposes), BASE_SEPOLIA_RPC_ENDPOINT,
 *      ETHERSCAN_API_KEY.
 *   2. npm run governance:rehearse:sepolia            every check must PASS
 *   3. DRY_RUN=true npm run governance:setup:baseSepolia   sends nothing; read the plan it prints
 *   4. npm run governance:setup:baseSepolia
 *   5. Raise the owner Safe to its final threshold in the Safe app (2-of-3), if not done before.
 *   6. From then on, owner-only calls go through scripts/governance/operation.js.
 * Resume after a failure between deployment and handover: MANAGER_ADDRESS=<manager> and
 * MANAGER_DEPLOY_BLOCK=<its deployment block>; the manager must pass step 3 as it is.
 */

const hre = require("hardhat");
const path = require("path");
const { execSync } = require("child_process");
const plan = require("./lib/access-manager-plan.js");
const { proposeAndExecute, safePreflight } = require("../lib/safe-multisend");
const { networkConfig, BASE_MAINNET_DIAMOND, BASE_SEPOLIA_DIAMOND } = require("../upgrades/upgrade-scrum521-oracle-reorg-underflow.js");
const { gitProvenance, pollUntil, writeRecord } = require("../upgrades/upgrade-scrum559-market-orders.js");
const { DIAMOND_FACETS } = require("../upgrades/upgrade-scrum492-certik-round2.js");

const BASE_MAINNET_CHAIN_ID = 8453;
const BASE_SEPOLIA_CHAIN_ID = 84532;
const SAFE_ABI = ["function getOwners() view returns (address[])", "function getThreshold() view returns (uint256)", "function VERSION() view returns (string)"];
const DIAMOND_ABI = [
  "function owner() view returns (address)",
  "function transferOwnership(address)",
  "function facetAddress(bytes4) view returns (address)",
  "function pauseTrading()",
  "function unpauseTrading()",
  "function isTradingPaused() view returns (bool)",
  "function setMaxOracleStaleness(uint32)",
  "function getMaxOracleStaleness() view returns (uint32)",
];
/** The public Base Sepolia RPC answers eth_getLogs for at most 200 blocks. */
const LOG_CHUNK_BLOCKS = Number(process.env.LOG_CHUNK_BLOCKS || 200);
const MAX_LOG_REQUESTS = 3000;
const MIN_BALANCE = ethers.utils.parseEther("0.003");

function refuseMainnet({ name, chainId, diamond }) {
  const hits = [];
  if (name === "base") hits.push(`network "${name}"`);
  if (chainId !== undefined && Number(chainId) === BASE_MAINNET_CHAIN_ID) hits.push(`chain ID ${BASE_MAINNET_CHAIN_ID}`);
  if (diamond && diamond.toLowerCase() === BASE_MAINNET_DIAMOND.toLowerCase()) hits.push(`Diamond ${BASE_MAINNET_DIAMOND}`);
  if (hits.length) throw new Error(`Refusing Base mainnet (${hits.join(", ")}). Its CertiK and SCRUM-214 cuts come first; the mainnet handover is a separate decision.`);
}

const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

/** A Safe's owners and threshold, or a refusal if `address` does not answer as a Safe. */
async function readSafe(address, label) {
  if (!address || !ethers.utils.isAddress(address)) throw new Error(`${label}: not an address (${address})`);
  if ((await ethers.provider.getCode(address)) === "0x") throw new Error(`${label} ${address} has no code: it must be a Safe, not a plain account`);
  const safe = new ethers.Contract(address, SAFE_ABI, ethers.provider);
  try {
    const [owners, threshold, version] = await Promise.all([safe.getOwners(), safe.getThreshold(), safe.VERSION()]);
    return { address: ethers.utils.getAddress(address), owners: owners.map((o) => ethers.utils.getAddress(o)), threshold: threshold.toNumber(), version };
  } catch (e) {
    throw new Error(`${label} ${address} does not answer as a Safe (getOwners/getThreshold/VERSION): ${e.message}`);
  }
}

/** The manager's logs in [from, to], read in chunks the RPC accepts. */
async function managerLogs(address, from, to) {
  if (to < from) return [];
  if ((to - from + 1) / LOG_CHUNK_BLOCKS > MAX_LOG_REQUESTS) {
    throw new Error(`${to - from + 1} blocks of logs to read at ${LOG_CHUNK_BLOCKS} a request: set LOG_CHUNK_BLOCKS higher if the RPC allows it`);
  }
  const logs = [];
  for (let start = from; start <= to; start += LOG_CHUNK_BLOCKS) {
    const end = Math.min(to, start + LOG_CHUNK_BLOCKS - 1);
    logs.push(...(await ethers.provider.getLogs({ address, fromBlock: start, toBlock: end })));
  }
  return logs;
}

/** The revert data inside an ethers v5 error, wherever the provider put it. */
function revertData(e) {
  for (const candidate of [e?.data, e?.error?.data, e?.error?.error?.data, e?.data?.data]) {
    if (typeof candidate === "string" && candidate.startsWith("0x")) return candidate;
  }
  const body = e?.error?.body || e?.body;
  if (body) {
    try {
      const data = JSON.parse(body).error?.data;
      if (typeof data === "string") return data;
    } catch {
      /* not JSON */
    }
  }
  return null;
}

/**
 * "OK", or the name of the custom error an eth_call from `from` reverts with. Sends nothing. Raw
 * eth_call: ethers v5's provider.call returns a revert's data as if it were the call's result.
 */
async function simulate({ from, to, data, interfaces }) {
  try {
    await ethers.provider.send("eth_call", [{ from, to, data }, "latest"]);
    return "OK";
  } catch (e) {
    const raw = revertData(e);
    if (!raw || raw === "0x") return `reverted without data (${String(e.message).slice(0, 80)})`;
    for (const iface of interfaces) {
      try {
        return iface.parseError(raw).name;
      } catch {
        /* next */
      }
    }
    return `reverted ${raw.slice(0, 10)}`;
  }
}

/** The plan's functions against what this build gates on the owner, and the Diamond's routing. */
async function tableProblems(table, diamond) {
  const gated = {};
  for (const name of DIAMOND_FACETS) {
    const artifact = await hre.artifacts.readArtifact(name);
    const info = await hre.artifacts.getBuildInfo(`${artifact.sourceName}:${name}`);
    if (!info) throw new Error(`No build-info for ${name}: compile first`);
    Object.assign(gated, plan.ownerGatedFunctions(info, [name]));
  }
  const problems = [];
  const inTable = new Set(table.diamond.map((f) => f.selector));
  for (const [selector, f] of Object.entries(gated)) if (!inTable.has(selector)) problems.push(`${f.contract}.${f.fn} (${selector}) checks the owner but is not in the plan`);
  for (const f of table.diamond) if (!gated[f.selector]) problems.push(`${f.contract}.${f.fn} (${f.selector}) is in the plan but this build does not gate it on the owner`);
  const loupe = new ethers.Contract(diamond, DIAMOND_ABI, ethers.provider);
  for (const f of table.diamond) {
    if (same(await loupe.facetAddress(f.selector), ethers.constants.AddressZero)) problems.push(`the Diamond does not route ${f.contract}.${f.fn} (${f.selector})`);
  }
  return problems;
}

function printPlan({ table, delay, ownerSafe, guardianSafe }) {
  const name = (r) => plan.ROLE_NAME[r];
  console.log(`  Plan:      delay ${delay} s (${(delay / 3600).toFixed(1)} h); a scheduled call expires 1 week after it is ready`);
  console.log(`             owner Safe ${ownerSafe.address}: ADMIN and DELAYED (delay), IMMEDIATE and GUARDIAN (no delay)`);
  console.log(`             guardian Safe ${guardianSafe.address}: GUARDIAN (pause, and cancel any delayed call but a guardian's removal)`);
  for (const role of [plan.ROLE.DELAYED, plan.ROLE.IMMEDIATE, plan.ROLE.GUARDIAN]) {
    const fns = table.diamond.filter((f) => f.role === role).map((f) => f.fn);
    console.log(`  ${name(role).padEnd(10)} ${fns.join(", ")}`);
  }
  console.log(`  Manager:   ${table.manager.map((f) => f.fn).join(", ")} cancellable by the guardian; revokeRole is not`);
}

/**
 * The whole setup. `opts` is the rehearsal's hook: { signer, diamond, ownerSafe, guardianSafe,
 * safeClient: { preflight, proposeAndExecute }, recordDir, skipVerify, dryRun, allowSharedSigners,
 * managerAddress, managerDeployBlock }. Each falls back to its environment variable.
 */
async function runSetup(opts = {}) {
  const cfg = networkConfig();
  refuseMainnet({ name: cfg.name });
  const chainId = Number((await ethers.provider.getNetwork()).chainId);
  refuseMainnet({ name: cfg.name, chainId });
  if (!cfg.local && chainId !== BASE_SEPOLIA_CHAIN_ID) throw new Error(`Base Sepolia only; this RPC serves chain ${chainId}`);

  const env = process.env;
  const diamond = ethers.utils.getAddress(opts.diamond || env.DIAMOND_ADDRESS || cfg.diamond || "");
  refuseMainnet({ name: cfg.name, chainId, diamond });
  if (!cfg.local && !same(diamond, BASE_SEPOLIA_DIAMOND)) throw new Error(`Only the Base Sepolia Diamond ${BASE_SEPOLIA_DIAMOND}, not ${diamond}`);
  if ((await ethers.provider.getCode(diamond)) === "0x") throw new Error(`No code at Diamond ${diamond}`);
  const delay = plan.DELAY_BY_NETWORK[cfg.name];
  if (!delay) throw new Error(`No delay planned for network ${cfg.name}`);
  const dryRun = opts.dryRun ?? env.DRY_RUN === "true";
  const skipVerify = opts.skipVerify ?? (cfg.local || env.SKIP_VERIFY === "true");
  const allowShared = opts.allowSharedSigners ?? env.ALLOW_SHARED_GUARDIAN_SIGNERS === "true";
  const signer = opts.signer || (await ethers.getSigners())[0];
  if (!signer) throw new Error("No deployer: set PRIVATE_KEY");
  const deployer = await signer.getAddress();

  // ---- 1. pre-flight ----------------------------------------------------------------------------
  const diamondC = new ethers.Contract(diamond, DIAMOND_ABI, ethers.provider);
  const owner = await diamondC.owner();
  const ownerSafe = await readSafe(opts.ownerSafe || env.SAFE_ADDRESS, "SAFE_ADDRESS (owner Safe)");
  if (!same(owner, ownerSafe.address)) throw new Error(`The Diamond's owner is ${owner}, not the owner Safe ${ownerSafe.address}. Already handed over?`);
  const guardianSafe = await readSafe(opts.guardianSafe || env.GUARDIAN_SAFE, "GUARDIAN_SAFE");
  if (same(guardianSafe.address, ownerSafe.address)) throw new Error("GUARDIAN_SAFE is the owner Safe: the guardian must be a different Safe, or it cannot stop the owner Safe");
  const shared = guardianSafe.owners.filter((o) => ownerSafe.owners.some((x) => same(x, o)));
  if (shared.length && !allowShared) {
    throw new Error(`The guardian Safe shares signer(s) ${shared.join(", ")} with the owner Safe: one stolen key would then defeat both. Use separate keys, or set ALLOW_SHARED_GUARDIAN_SIGNERS=true for a test setup.`);
  }
  if (!ownerSafe.owners.some((o) => same(o, deployer))) throw new Error(`The deployer ${deployer} is not an owner of the owner Safe ${ownerSafe.address}, so it cannot propose the handover`);

  const gov = plan.readGovernanceBuild({ compile: false });
  const table = await plan.resolveTable();
  const problems = await tableProblems(table, diamond);
  if (problems.length) throw new Error(`The plan does not match this build or the Diamond:\n    - ${problems.join("\n    - ")}`);
  const facetInfo = await hre.artifacts.getBuildInfo("contracts/facets/SettlementFacet.sol:SettlementFacet");
  const provenance = gitProvenance();

  const client = opts.safeClient || { preflight: safePreflight, proposeAndExecute };
  const sp = await client.preflight({ safeAddress: ownerSafe.address, chainId, signer: deployer, provider: ethers.provider });
  if (sp.pending > 0) throw new Error(`The owner Safe has ${sp.pending} queued proposal(s): execute or reject them first`);
  if (!cfg.local && (await signer.getBalance()).lt(MIN_BALANCE)) throw new Error(`The deployer holds under ${ethers.utils.formatEther(MIN_BALANCE)} ETH`);

  const resumeAt = opts.managerAddress || env.MANAGER_ADDRESS;
  console.log("==========================================================");
  console.log("  SCRUM-492 — Diamond owner → OpenZeppelin AccessManager (CertiK DOE-01, DOE-14)");
  console.log("==========================================================");
  console.log(`  Network:   ${cfg.name} (chainId ${chainId})`);
  console.log(`  Diamond:   ${diamond}, owner ${owner}`);
  console.log(`  Owner:     Safe ${ownerSafe.threshold}-of-${ownerSafe.owners.length} v${ownerSafe.version}: ${ownerSafe.owners.join(", ")}`);
  console.log(`  Guardian:  Safe ${guardianSafe.threshold}-of-${guardianSafe.owners.length} v${guardianSafe.version}: ${guardianSafe.owners.join(", ")}${shared.length ? `  ⚠ shares ${shared.join(", ")} with the owner Safe` : ""}`);
  console.log(`  Deployer:  ${deployer}`);
  console.log(`  Code:      ${provenance.commit}${provenance.dirty.length ? " + UNCOMMITTED CHANGES" : ""}`);
  console.log(`  Builds:    Diamond ${facetInfo.id}; governance ${gov.id} (AccessManager, OpenZeppelin ${gov.openzeppelin}, solc ${gov.solc}, ${gov.bytes} bytes, runtime ${gov.runtimeKeccak})`);
  console.log(`  Functions: the plan's 22 are exactly the owner-only functions of this build, and the Diamond routes each`);
  console.log(`  Handover:  ${sp.direct ? "1-of-1 owner Safe, executed directly" : `${sp.threshold}-of-${sp.owners.length} owner Safe, proposed through the Safe Transaction Service`}`);
  if (resumeAt) console.log(`  Resume:    manager ${resumeAt} from block ${opts.managerDeployBlock || env.MANAGER_DEPLOY_BLOCK}`);
  printPlan({ table, delay, ownerSafe, guardianSafe });
  console.log("==========================================================");
  if (dryRun) {
    console.log("DRY_RUN — stopping before any deployment.");
    return { dryRun: true, table };
  }

  const recordDir = opts.recordDir || path.join(hre.config.paths.root, "deployments", cfg.name);
  const recordFile = path.join(recordDir, `scrum492-access-manager-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  const record = {
    ticket: "SCRUM-492",
    findings: ["DOE-01", "DOE-14"],
    network: cfg.name,
    chainId,
    diamond,
    delaySeconds: delay,
    ownerSafe,
    guardianSafe,
    deployer,
    git: provenance,
    diamondBuild: facetInfo.id,
    governanceBuild: { id: gov.id, solc: gov.solc, settings: gov.settings, sha256: gov.sha256, openzeppelin: gov.openzeppelin, contract: `${plan.MANAGER_SOURCE}:AccessManager`, runtimeKeccak: gov.runtimeKeccak, bytes: gov.bytes },
    roles: { ADMIN: plan.ADMIN_ROLE, ...plan.ROLE },
    members: plan.expectedMembers({ ownerSafe: ownerSafe.address, guardianSafe: guardianSafe.address, delay }),
    guardianOf: { DELAYED: "GUARDIAN" },
    diamondFunctions: table.diamond.map(({ contract, fn, signature, selector, role, why }) => ({ contract, fn, signature, selector, role: plan.ROLE_NAME[role], why })),
    managerFunctionsCancellableByGuardian: table.manager.map(({ fn, selector }) => ({ fn, selector })),
  };

  // ---- 2. deploy and configure ------------------------------------------------------------------
  let manager;
  let fromBlock;
  let setupLogs = null;
  if (resumeAt) {
    manager = plan.managerAt(resumeAt, signer);
    fromBlock = Number(opts.managerDeployBlock || env.MANAGER_DEPLOY_BLOCK);
    if (!fromBlock) throw new Error("MANAGER_DEPLOY_BLOCK is required with MANAGER_ADDRESS");
    if ((await ethers.provider.getCode(resumeAt)) !== gov.artifact.deployedBytecode) throw new Error(`${resumeAt} does not carry the governance build's AccessManager code`);
    setupLogs = await managerLogs(manager.address, fromBlock, await ethers.provider.getBlockNumber());
    record.manager = manager.address;
    record.resumedFromBlock = fromBlock;
    console.log(`--- Step 2: resumed — manager ${manager.address}, ${setupLogs.length} log(s) since block ${fromBlock} ---`);
  } else {
    console.log("--- Step 2: deploy and configure ---");
    const confirmations = cfg.local ? 1 : 2;
    manager = await plan.managerFactory(signer, gov).deploy(deployer);
    const deployReceipt = await manager.deployTransaction.wait(confirmations);
    console.log(`  Deployed AccessManager at ${manager.address} (tx ${deployReceipt.transactionHash}, block ${deployReceipt.blockNumber})`);
    console.log(`  (to resume: export MANAGER_ADDRESS=${manager.address} MANAGER_DEPLOY_BLOCK=${deployReceipt.blockNumber})`);
    if ((await ethers.provider.getCode(manager.address)) !== gov.artifact.deployedBytecode) throw new Error("The deployed AccessManager's code differs from the governance build");
    const calls = plan.configurationCalls({ iface: manager.interface, managerAddress: manager.address, diamond, table, ownerSafe: ownerSafe.address, guardianSafe: guardianSafe.address, deployer, delay });
    const configureReceipt = await (await manager.multicall(calls.map((c) => c.data))).wait(confirmations);
    console.log(`  Configured in one multicall of ${calls.length} calls (tx ${configureReceipt.transactionHash}, block ${configureReceipt.blockNumber}); the last renounced the deployer's admin role`);
    fromBlock = deployReceipt.blockNumber;
    setupLogs = [...deployReceipt.logs, ...configureReceipt.logs].filter((l) => same(l.address, manager.address));
    Object.assign(record, {
      manager: manager.address,
      deployTxHash: deployReceipt.transactionHash,
      deployBlock: deployReceipt.blockNumber,
      configureTxHash: configureReceipt.transactionHash,
      configureBlock: configureReceipt.blockNumber,
      configurationCalls: calls.map(({ fn, args }) => ({ fn, args: JSON.parse(JSON.stringify(args)) })),
    });
  }

  // ---- 3. read back -------------------------------------------------------------------------------
  const check = (logs) => plan.checkManager({ manager, diamond, table, ownerSafe: ownerSafe.address, guardianSafe: guardianSafe.address, deployer, delay, logs });
  const setupProblems = await check(setupLogs);
  record.readBack = setupProblems.length ? { passed: false, problems: setupProblems } : { passed: true };
  writeRecord(recordFile, record);
  console.log(`--- Step 3: read back --- record ${path.relative(hre.config.paths.root, recordFile)}`);
  if (setupProblems.length) throw new Error(`The manager is not the plan; ownership NOT handed over:\n    - ${setupProblems.join("\n    - ")}`);
  console.log("  ✔ roles, delays, guardian, function roles and logs are exactly the plan; the deployer holds no role");

  // ---- 4. verify ------------------------------------------------------------------------------------
  if (!skipVerify) {
    console.log("--- Step 4: verify on Basescan ---");
    try {
      execSync(`npx hardhat --config ${plan.GOVERNANCE_CONFIG} verify --network ${cfg.name} --contract ${plan.MANAGER_SOURCE}:AccessManager ${manager.address} ${deployer}`, { cwd: hre.config.paths.root, stdio: "inherit" });
      record.verified = true;
    } catch (e) {
      record.verified = false;
      console.warn(`  ⚠ verification failed (${e.message.split("\n")[0]}) — verify by hand: npx hardhat --config ${plan.GOVERNANCE_CONFIG} verify --network ${cfg.name} ${manager.address} ${deployer}`);
    }
    writeRecord(recordFile, record);
  }

  // ---- 5. handover --------------------------------------------------------------------------------
  console.log("--- Step 5: handover ---");
  const lastSetupBlock = Math.max(...setupLogs.map((l) => l.blockNumber), fromBlock);
  const since = await managerLogs(manager.address, lastSetupBlock + 1, await ethers.provider.getBlockNumber());
  if (since.length) throw new Error(`The manager emitted ${since.length} log(s) after its setup (first in ${since[0].transactionHash}); ownership NOT handed over`);
  const again = await check(null);
  if (again.length) throw new Error(`The manager changed since step 3; ownership NOT handed over:\n    - ${again.join("\n    - ")}`);
  if (!same(await diamondC.owner(), ownerSafe.address)) throw new Error("The Diamond's owner changed since the pre-flight");
  const handoverData = diamondC.interface.encodeFunctionData("transferOwnership", [manager.address]);
  const executed = await client.proposeAndExecute({
    safeAddress: ownerSafe.address,
    chainId,
    rpcUrl: env[cfg.rpcEnv],
    signerKey: env.PRIVATE_KEY,
    transactions: [{ to: diamond, data: handoverData }],
    label: "SCRUM-492: Diamond ownership to the AccessManager",
  });
  Object.assign(record, { handover: { safeTxHash: executed.safeTxHash, txHash: executed.executionTxHash, block: executed.blockNumber, data: handoverData } });
  writeRecord(recordFile, record);

  // ---- 6. post-check ------------------------------------------------------------------------------
  console.log("--- Step 6: post-check ---");
  const newOwner = await pollUntil(() => diamondC.owner(), (o) => same(o, manager.address), cfg.local);
  const errors = new ethers.utils.Interface((await hre.artifacts.readArtifact("contracts/libraries/Errors.sol:Errors")).abi);
  const interfaces = [manager.interface, errors];
  const paused = await diamondC.isTradingPaused();
  const stop = diamondC.interface.encodeFunctionData(paused ? "unpauseTrading" : "pauseTrading", []);
  const pause = diamondC.interface.encodeFunctionData("pauseTrading", []);
  const unpause = diamondC.interface.encodeFunctionData("unpauseTrading", []);
  const delayed = diamondC.interface.encodeFunctionData("setMaxOracleStaleness", [await diamondC.getMaxOracleStaleness()]);
  const via = (inner) => manager.interface.encodeFunctionData("execute", [diamond, inner]);
  const expectations = [
    ["owner() is the manager", same(newOwner, manager.address) ? "OK" : `owner() is ${newOwner}`, "OK"],
    ["the owner Safe calls the Diamond directly", await simulate({ from: ownerSafe.address, to: diamond, data: stop, interfaces }), "NotContractOwner"],
    [`the owner Safe runs ${paused ? "unpauseTrading" : "pauseTrading"} through the manager`, await simulate({ from: ownerSafe.address, to: manager.address, data: via(stop), interfaces }), "OK"],
    ["the owner Safe runs a delayed change unscheduled", await simulate({ from: ownerSafe.address, to: manager.address, data: via(delayed), interfaces }), "AccessManagerNotScheduled"],
    ["the guardian Safe unpauses", await simulate({ from: guardianSafe.address, to: manager.address, data: via(unpause), interfaces }), "AccessManagerUnauthorizedCall"],
    ["the deployer pauses", await simulate({ from: deployer, to: manager.address, data: via(pause), interfaces }), "AccessManagerUnauthorizedCall"],
  ];
  if (!paused) expectations.push(["the guardian Safe pauses", await simulate({ from: guardianSafe.address, to: manager.address, data: via(pause), interfaces }), "OK"]);
  const finalProblems = await check(null);
  const failures = expectations.filter(([, got, want]) => got !== want).map(([what, got, want]) => `${what}: ${got}, expected ${want}`);
  failures.push(...finalProblems);
  for (const [what, got, want] of expectations) console.log(`  ${got === want ? "✔" : "✘"} ${what}: ${got}`);
  record.postCheck = failures.length ? { passed: false, problems: failures } : { passed: true, simulations: expectations.map(([what, got]) => ({ what, got })) };
  writeRecord(recordFile, record);
  if (failures.length) throw new Error(`Post-check FAILED — the manager owns the Diamond; investigate before anything else:\n    - ${failures.join("\n    - ")}`);

  console.log("==========================================================");
  console.log("  ✅ The Diamond's owner is the AccessManager");
  console.log(`  Manager:  ${manager.address}`);
  console.log(`  Handover: ${executed.executionTxHash} (block ${executed.blockNumber})`);
  console.log(`  Record:   ${path.relative(hre.config.paths.root, recordFile)}`);
  console.log("  Next: raise the owner Safe to its final threshold; owner calls now go through scripts/governance/operation.js");
  console.log("==========================================================");
  return { manager: manager.address, record: recordFile, handover: executed };
}

module.exports = { runSetup, refuseMainnet, readSafe, managerLogs, simulate, revertData, tableProblems };

if (require.main === module) {
  runSetup()
    .then(() => process.exit(0))
    .catch((e) => {
      console.error(`\n❌ ${e.message}`);
      process.exit(1);
    });
}
