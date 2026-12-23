/* global ethers */
/**
 * SCRUM-492 — ship the CertiK round-2 fixes to Base Sepolia, after the round-1 cut (2026-12-17).
 *
 * What changes on-chain, by finding:
 *   - ConditionManagerFacet: MiningDuration markets are no longer created (DOE-23); a difficulty market
 *     needs its deciding period to start more than 36 blocks after the oracle's tip (DOE-27); a resolved
 *     condition cannot be cancelled (DOE-18).
 *   - ConditionalTokensFacet: reportPayouts takes the reentrancy lock (DOE-26).
 *   - SettlementFacet: matchOrders and fillOrder check the condition again after their transfers
 *     (DOE-26); fillOrder charges a buyer's fee on top of the price, as matchOrders does (DOE-16).
 *   - ERC1155ReceiverFacet is removed: onERC1155Received and onERC1155BatchReceived are no longer
 *     routed, so the Diamond no longer accepts positions sent to it (DOE-25).
 *   - CertiKRound2Init, the cut's _init: the Diamond stops claiming IERC1155TokenReceiver (DOE-25) and
 *     claims IMarketData (DOE-17) through ERC-165.
 *   - setMaxOracleStaleness(3600), in the same Safe transaction as the cut: the 36-block margin of
 *     DOE-27 is sized for an oracle at most one hour behind Bitcoin, and the limit is 10800 today.
 *     The limit gates market creation only, never settlement or redemption.
 * The other round-2 findings changed nothing on-chain (DOE-01/14 governance, DOE-24 is pending).
 *
 * The cut: every selector of the three facets in FACETS moves to its new address, none is added, and
 * exactly the two receiver selectors are removed. The script refuses any other plan.
 *
 * Nothing else changes. The other twelve facets compile to the same bytes from this branch as from the
 * round-1 build (bytecodeHash is "none": the comment-only library edits change no code). The pre-flight
 * checks that every facet the cut leaves in place carries exactly this build's code, and the post-check
 * that the whole Diamond does. No storage layout changes.
 *
 * Markets already open are not touched: a MiningDuration question created before the cut resolves as
 * before, and a difficulty market created inside the new margin keeps trading until its cutoff. The
 * pre-flight scans the MiningDuration queues of the DURATION_SCAN_BLOCKS heights above the oracle's tip
 * and refuses if any question is queued there, unless ALLOW_PENDING_MINING_DURATION=true: CertiK is told
 * no such market is open. The scan cannot be complete (a start height has no upper bound): the record
 * states the window it covered.
 *
 * Base Sepolia only. Base mainnet is refused by network name, chain ID and Diamond address: it has not
 * had SCRUM-214 or round 1 yet, and is a separate decision.
 *
 * RUNBOOK (the live run is a separate decision)
 *
 *   1. Merge the round-2 PR, and run from the merge commit, so the record names the code. In .env:
 *      BASE_SEPOLIA_RPC_ENDPOINT, ETHERSCAN_API_KEY, SAFE_ADDRESS=0x01249C1cCb65d67f6490D6FC45ee0592d5c3cC37
 *      and PRIVATE_KEY, which must be a signer on that Safe and pays for the deployments and the
 *      execution (1-of-1 when this was written, signer 0x4EB98f6284C41142f8bEc04Bdb08A75f37592894).
 *   2. npm run upgrade:scrum492-r2:rehearse:sepolia
 *      Every check must PASS. Note the printed build id and the facets' runtime keccaks.
 *   3. DRY_RUN=true npm run upgrade:scrum492-r2:baseSepolia
 *      Sends nothing. Confirm the plan (3 facets replaced, 2 selectors removed, no Add), the staleness
 *      change, the MiningDuration scan, and the same build id as step 2.
 *   4. npm run upgrade:scrum492-r2:baseSepolia
 *      Deploys the three facets and CertiKRound2Init, verifies them, then executes the cut and the
 *      staleness change as one Safe MultiSend: both apply or neither does. A 1-of-1 Safe signs and
 *      executes directly; above a threshold of 1 it proposes through the Safe Transaction Service and
 *      waits for the other signers. The record and the kept build-info are written under
 *      deployments/baseSepolia/ as soon as the cut is mined. To resume after a failure between
 *      deployment and cut, export the printed NEW_*_ADDRESS values.
 *   5. Confirm with a tool other than this script:
 *        cast call 0x2f03d47520fb8bc8aDAab392BF280D99De7cAe3f "facetAddress(bytes4)(address)" 0xf23a6e61 \
 *          --rpc-url https://sepolia.base.org                                  must print 0x0
 *        cast call 0x2f03d47520fb8bc8aDAab392BF280D99De7cAe3f "getMaxOracleStaleness()(uint32)" \
 *          --rpc-url https://sepolia.base.org                                  must print 3600
 *   6. Commit the record and the build-info.
 *
 * ROLLBACK: the record's previousRouting has every selector of the cut. Replace each back to its previous
 * facet; Add the two receiver selectors back to the receiver facet the record names; setMaxOracleStaleness
 * back to the record's value. The ERC-165 flags stay as the init left them: a rollback that must restore
 * them needs its own _init. A wrong flag changes no transfer: ERC-1155 transfers call the receiver hook,
 * they do not consult ERC-165.
 *
 * Why a clean build: compile scope changes the bytes for identical source, so a partial compile deploys
 * facets nobody can reproduce. The npm scripts clean first and run with --no-compile, and the pre-flight
 * refuses anything but one build-info that covers every source under contracts/ as it is on disk.
 *
 * Env:
 *   BASE_SEPOLIA_RPC_ENDPOINT
 *   SAFE_ADDRESS, PRIVATE_KEY                 Safe route (see upgrade-scrum559-market-orders.js)
 *   NEW_<FACET>_FACET_ADDRESS (see FACETS),   optional, reuse a deployed contract of this exact build
 *   NEW_CERTIK_ROUND2_INIT_ADDRESS
 *   ALLOW_PENDING_MINING_DURATION=true        optional, cut even if the scan finds a MiningDuration question
 *   SKIP_VERIFY=true, DRY_RUN=true
 */

const hre = require("hardhat");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { proposeAndExecute, safeNetworkPrefix } = require("../lib/safe-multisend.js");
const { networkConfig, resolveDiamond, BASE_MAINNET_DIAMOND, BASE_SEPOLIA_DIAMOND } = require("./upgrade-scrum521-oracle-reorg-underflow.js");
const { COLLATERALS, gitProvenance, chooseRoute, impersonate, pollUntil, readRouting, routingDiff, writeRecord, _test: cleanBuild } = require("./upgrade-scrum559-market-orders.js");
const { _test: linking } = require("./upgrade-scrum214-hardening.js");
const { SEPOLIA_BLOCK_HEADER_UTILS, LIBRARY } = require("./upgrade-scrum492-certik-fixes.js");

const FacetCutAction = { Add: 0, Replace: 1, Remove: 2 };
const BASE_MAINNET_CHAIN_ID = 8453;
const MAX_RUNTIME_BYTES = 24576; // EIP-170
const MIN_DEPLOYER_BALANCE = ethers.utils.parseEther("0.002"); // four deployments and the Safe execution on Base
const INIT_NAME = "CertiKRound2Init";
const INIT_ENV = "NEW_CERTIK_ROUND2_INIT_ADDRESS";
/** DOE-27: the limit the 36-block creation margin is sized for. */
const TARGET_MAX_ORACLE_STALENESS = 3600;
/** Heights above the oracle's tip whose MiningDuration queue the pre-flight reads: two difficulty periods and the settlement delay. */
const DURATION_SCAN_BLOCKS = 2 * 2016 + 6;
const SCAN_CONCURRENCY = 25;
/** Every contract scripts/deploy-safe-owned.js puts behind the Diamond after this cut. */
const DIAMOND_FACETS = [
  "DiamondCutFacet", "DiamondLoupeFacet", "OwnershipFacet", "ERC1155Facet", "ConditionalTokensFacet", "ConditionManagerFacet",
  "DoefinV1BlockHeaderOracle", "AccessControlFacet", "AdminConfigFacet", "MarketDataFacet", "OracleAdapterFacet",
  "SignatureVerifierFacet", "NonceManagerFacet", "SettlementFacet", "SettlementAdminFacet",
];

/** The facets this cut replaces. None adds a selector. */
const FACETS = [
  { key: "conditionManager", name: "ConditionManagerFacet", env: "NEW_CONDITION_MANAGER_FACET_ADDRESS", findings: "DOE-18, DOE-23, DOE-27" },
  { key: "conditionalTokens", name: "ConditionalTokensFacet", env: "NEW_CONDITIONAL_TOKENS_FACET_ADDRESS", findings: "DOE-26" },
  { key: "settlement", name: "SettlementFacet", env: "NEW_SETTLEMENT_FACET_ADDRESS", findings: "DOE-16, DOE-26" },
];
/** DOE-25: the selectors of the removed ERC1155ReceiverFacet. */
const RECEIVER = new ethers.utils.Interface([
  "function onERC1155Received(address,address,uint256,uint256,bytes) returns (bytes4)",
  "function onERC1155BatchReceived(address,address,uint256[],uint256[],bytes) returns (bytes4)",
]);
const REMOVED = Object.values(RECEIVER.functions).map((f) => ({ name: f.name, selector: RECEIVER.getSighash(f).toLowerCase() }));
const RECEIVER_INTERFACE_ID = "0x4e2312e0";

/** ERC-165 id of an interface: the XOR of its function selectors. */
async function interfaceId(name) {
  const iface = new ethers.utils.Interface((await hre.artifacts.readArtifact(name)).abi);
  const id = Object.values(iface.functions).reduce((acc, f) => acc ^ parseInt(iface.getSighash(f).slice(2), 16), 0) >>> 0;
  return "0x" + id.toString(16).padStart(8, "0");
}

function refuseMainnet({ name, chainId, diamond }) {
  const hits = [];
  if (name === "base") hits.push(`network "${name}"`);
  if (chainId !== undefined && Number(chainId) === BASE_MAINNET_CHAIN_ID) hits.push(`chain ID ${BASE_MAINNET_CHAIN_ID}`);
  if (diamond && diamond.toLowerCase() === BASE_MAINNET_DIAMOND.toLowerCase()) hits.push(`Diamond ${BASE_MAINNET_DIAMOND}`);
  if (hits.length) throw new Error(`Refusing Base mainnet (${hits.join(", ")}). This script ships SCRUM-492 round 2 to Base Sepolia only.`);
}

/** Network, chain ID and Diamond. The name is checked first: that needs no RPC, so it holds before anything can be sent. */
async function resolveTarget(opts = {}) {
  const cfg = networkConfig();
  refuseMainnet({ name: cfg.name });
  const chainId = Number((await ethers.provider.getNetwork()).chainId);
  refuseMainnet({ name: cfg.name, chainId });
  if (cfg.chainId !== null && chainId !== cfg.chainId) throw new Error(`Expected chainId ${cfg.chainId} for network "${cfg.name}", provider reports ${chainId}`);
  const diamond = opts.diamond || (await resolveDiamond(cfg));
  refuseMainnet({ name: cfg.name, chainId, diamond });
  if (!cfg.local && diamond.toLowerCase() !== BASE_SEPOLIA_DIAMOND.toLowerCase()) {
    throw new Error(`SCRUM-492 round 2 cuts only the Base Sepolia Diamond ${BASE_SEPOLIA_DIAMOND}, not ${diamond}. Is a stale DIAMOND_ADDRESS leaking from .env?`);
  }
  if ((await ethers.provider.getCode(diamond)) === "0x") throw new Error(`No bytecode at Diamond ${diamond} on ${cfg.name}`);
  return { cfg, chainId, diamond };
}

/** The clean build to deploy from, or a refusal naming what is wrong with what is there. */
async function readCleanBuild() {
  const remedy = "Run: npx hardhat clean && npx hardhat compile (the npm scripts do this), then run with --no-compile.";
  const dir = path.join(hre.config.paths.artifacts, "build-info");
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".json")) : [];
  if (files.length !== 1) throw new Error(`Not a clean build: ${files.length} build-info files, a clean build leaves exactly one. ${remedy}`);
  const file = path.join(dir, files[0]);
  const raw = fs.readFileSync(file);
  const info = JSON.parse(raw);
  const onDisk = cleanBuild.listSources();
  const compiler = cleanBuild.configuredCompiler();
  const problems = new Set();
  const contracts = {};
  for (const name of [...FACETS.map((f) => f.name), INIT_NAME]) {
    const artifact = await hre.artifacts.readArtifact(name);
    cleanBuild.buildProblems({ buildInfoCount: files.length, info, artifact, onDisk, readSource: cleanBuild.readSource, compiler }).forEach((p) => problems.add(p));
    const bytes = (artifact.deployedBytecode.length - 2) / 2;
    if (bytes > MAX_RUNTIME_BYTES) problems.add(`${name} is ${bytes} bytes, over the ${MAX_RUNTIME_BYTES} byte limit`);
    contracts[name] = { bytes, runtimeKeccak: ethers.utils.keccak256(artifact.deployedBytecode) };
  }
  if (problems.size) throw new Error(`Not a clean build:\n    - ${[...problems].join("\n    - ")}\n  ${remedy}`);
  return { id: info.id, file, solc: info.solcLongVersion, sources: Object.keys(info.input.sources).length, sha256: crypto.createHash("sha256").update(raw).digest("hex"), contracts };
}

function selectorsOf(factory) {
  return Object.values(factory.interface.functions)
    .filter((f) => f.type === "function")
    .map((f) => ({ name: f.name, selector: factory.interface.getSighash(f).toLowerCase() }));
}

/**
 * The facets the Diamond routes whose code is not this build's, identified by their selector sets.
 * `skip` holds addresses not checked: before the cut, the facets it replaces or removes.
 */
async function codeNotFromThisBuild(loupe, skip = new Set()) {
  const libraries = { [LIBRARY]: SEPOLIA_BLOCK_HEADER_UTILS };
  const byName = {};
  for (const name of DIAMOND_FACETS) {
    const factory = await ethers.getContractFactory(name, name === "DoefinV1BlockHeaderOracle" ? { libraries } : {});
    byName[selectorsOf(factory).map((s) => s.selector).sort().join()] = name;
  }
  const problems = [];
  const matched = {};
  for (const facet of await loupe.facets()) {
    const address = facet.facetAddress.toLowerCase();
    if (skip.has(address)) continue;
    const name = byName[facet.functionSelectors.map((s) => s.toLowerCase()).sort().join()];
    if (!name) {
      problems.push(`${address} serves a selector set that no facet of this build has`);
      continue;
    }
    try {
      await linking.assertCode(name, address, name === "DoefinV1BlockHeaderOracle" ? libraries : undefined);
      matched[name] = address;
    } catch (e) {
      problems.push(`${address} (${name}) does not carry this build's code`);
    }
  }
  return { problems, matched };
}

/** Replace plan for one facet, plus any selector the new ABI would strand on its old facet. */
async function planFacet(loupe, spec) {
  const selectors = selectorsOf(await ethers.getContractFactory(spec.name));
  const replace = [];
  const add = [];
  const oldFacets = new Set();
  const previous = {};
  for (const s of selectors) {
    const current = (await loupe.facetAddress(s.selector)).toLowerCase();
    previous[s.selector] = current;
    if (current === ethers.constants.AddressZero) add.push(s);
    else {
      replace.push(s);
      oldFacets.add(current);
    }
  }
  const mine = new Set(selectors.map((s) => s.selector));
  const stranded = [];
  for (const f of oldFacets) {
    for (const sel of await loupe.facetFunctionSelectors(f)) if (!mine.has(sel.toLowerCase())) stranded.push({ facet: f, selector: sel.toLowerCase() });
  }
  return { key: spec.key, name: spec.name, selectors, replace, add, oldFacets: [...oldFacets], stranded, previous };
}

/** Where the receiver selectors are routed today, and what else their facet serves. */
async function planRemoval(loupe) {
  const previous = {};
  const facets = new Set();
  for (const s of REMOVED) {
    const current = (await loupe.facetAddress(s.selector)).toLowerCase();
    previous[s.selector] = current;
    if (current !== ethers.constants.AddressZero) facets.add(current);
  }
  const removed = new Set(REMOVED.map((s) => s.selector));
  const others = [];
  for (const f of facets) for (const sel of await loupe.facetFunctionSelectors(f)) if (!removed.has(sel.toLowerCase())) others.push({ facet: f, selector: sel.toLowerCase() });
  return { selectors: REMOVED, previous, facets: [...facets], others };
}

/** How the plans differ from the planned cut. Empty means it is the planned cut. */
function planProblems(plans, removal) {
  const problems = [];
  const seen = new Map();
  for (const p of plans) {
    if (p.add.length) problems.push(`${p.name}: Add is [${p.add.map((s) => s.name).join(", ")}], expected none`);
    if (p.stranded.length) problems.push(`${p.name}: ${p.stranded.length} selector(s) on its old facet are not in the new ABI: ${p.stranded.map((s) => s.selector).join(", ")}`);
    if (p.oldFacets.length !== 1) problems.push(`${p.name}: its selectors sit on ${p.oldFacets.length} facets, expected one`);
    for (const s of p.selectors) {
      if (seen.has(s.selector)) problems.push(`${s.selector} is in both ${seen.get(s.selector)} and ${p.name}`);
      seen.set(s.selector, p.name);
    }
  }
  const oldFacets = plans.flatMap((p) => p.oldFacets);
  if (new Set(oldFacets).size !== oldFacets.length) problems.push("two facets of this cut sit on the same old facet");
  const unrouted = removal.selectors.filter((s) => removal.previous[s.selector] === ethers.constants.AddressZero);
  if (unrouted.length) problems.push(`${unrouted.map((s) => s.name).join(", ")} not routed: nothing to remove`);
  if (removal.facets.length > 1) problems.push(`the receiver selectors sit on ${removal.facets.length} facets, expected one`);
  if (removal.others.length) problems.push(`the receiver facet also serves ${removal.others.map((s) => s.selector).join(", ")}: removing only the receiver selectors would leave it behind`);
  if (removal.facets.some((f) => oldFacets.includes(f))) problems.push("the receiver selectors sit on a facet this cut replaces");
  for (const s of removal.selectors) if (seen.has(s.selector)) problems.push(`${s.name} is in the new ${seen.get(s.selector)}`);
  return problems;
}

/**
 * MiningDuration questions queued at the `blocks` heights above `fromHeight` whose market will still
 * resolve, since a queue is read only when the oracle reaches its height. Read at `blockTag` when given.
 * A question whose condition is already resolved (voided by the owner) is skipped at settlement
 * (CTF-005), so it is listed under `resolved`, not `found`. voidCondition takes a question out of its
 * queue only when the question has a record (round 1 on): an older one stays queued until its height,
 * resolved. A cancelled condition that is not voided still resolves through the adapter: it is `found`.
 */
async function pendingMiningDuration(diamond, fromHeight, { blocks = DURATION_SCAN_BLOCKS, provider = ethers.provider, blockTag } = {}) {
  const adapter = new ethers.Contract(diamond, (await hre.artifacts.readArtifact("OracleAdapterFacet")).abi, provider);
  const ctf = new ethers.Contract(diamond, ["function getPayoutNumerators(bytes32 conditionId) view returns (uint256[])"], provider);
  const o = blockTag === undefined ? {} : { blockTag };
  const found = [];
  for (let start = fromHeight + 1; start <= fromHeight + blocks; start += SCAN_CONCURRENCY) {
    const heights = [];
    for (let h = start; h < start + SCAN_CONCURRENCY && h <= fromHeight + blocks; h++) heights.push(h);
    const queues = await Promise.all(heights.map((h) => adapter.getDurationQuestionsAtBlock(h, o)));
    queues.forEach((q, i) => q.forEach((question) => found.push({ settlementBlock: heights[i], conditionId: question.conditionId, startBlockHeight: question.startBlockHeight.toNumber(), blockCount: question.blockCount.toNumber() })));
  }
  const open = [];
  const resolved = [];
  for (const q of found) ((await ctf.getPayoutNumerators(q.conditionId, o)).some((n) => !n.isZero()) ? resolved : open).push(q);
  return { from: fromHeight + 1, to: fromHeight + blocks, found: open, resolved };
}

/** What the cut must not change, and what live actors may only advance, read at one block when `blockTag` is given. */
async function readState(diamond, blockTag) {
  const o = blockTag === undefined ? {} : { blockTag };
  const at = (n) => ethers.getContractAt(n, diamond);
  const [admin, config, verifier, oracle, adapter, loupe] = await Promise.all(["SettlementAdminFacet", "AdminConfigFacet", "SignatureVerifierFacet", "IDoefinBlockHeaderOracle", "OracleAdapterFacet", "DiamondLoupeFacet"].map(at));
  const marketDataId = await interfaceId("IMarketData");
  const [operator, paused, maxFeeRateBps, [feeReceiver, resolutionFeeBps], maxOracleStaleness, domainSeparator, height, tip, created, resolved, receiverInterface, marketDataInterface] = await Promise.all([
    admin.getOperator(o),
    admin.isTradingPaused(o),
    config.getMaxFeeRate(o),
    config.getFees(o),
    config.getMaxOracleStaleness(o),
    verifier.getDomainSeparator(o),
    oracle.getCurrentBlockHeight(o),
    oracle.getLatestBlockHeader(o),
    adapter.getTotalQuestionsCreated(o),
    adapter.getTotalQuestionsResolved(o),
    loupe.supportsInterface(RECEIVER_INTERFACE_ID, o),
    loupe.supportsInterface(marketDataId, o),
  ]);
  const units = {};
  const accruedFees = {};
  for (const [symbol, token] of Object.entries(COLLATERALS)) {
    units[symbol] = (await config.getCollateralUnit(token, o)).toString();
    accruedFees[symbol] = (await config.getAccruedFees(token, o)).toString();
  }
  return {
    operator,
    paused,
    maxFeeRateBps,
    feeReceiver,
    resolutionFeeBps,
    maxOracleStaleness,
    domainSeparator,
    units,
    accruedFees,
    interfaces: { [`IERC1155TokenReceiver ${RECEIVER_INTERFACE_ID}`]: receiverInterface, [`IMarketData ${marketDataId}`]: marketDataInterface },
    oracle: { height: height.toNumber(), tipHash: tip.blockHash, tipTimestamp: Number(tip.timestamp) },
    questions: { created: created.toNumber(), resolved: resolved.toNumber() },
  };
}

/**
 * Compare state around the cut. The cut writes the two ERC-165 flags and the staleness limit, nothing
 * else of this. Live actors (settlement, the block-indexer, market makers) can advance accrued fees, the
 * oracle and the question totals in the same window: a rise is noted, a fall is a problem.
 */
function compareAroundCut(before, after) {
  const notes = [];
  const problems = [];
  for (const k of ["operator", "paused", "maxFeeRateBps", "feeReceiver", "resolutionFeeBps", "domainSeparator"]) {
    if (before[k] !== after[k]) problems.push(`${k} changed ${before[k]} → ${after[k]}`);
  }
  if (after.maxOracleStaleness !== TARGET_MAX_ORACLE_STALENESS) problems.push(`maxOracleStaleness is ${after.maxOracleStaleness}, expected ${TARGET_MAX_ORACLE_STALENESS}`);
  else if (before.maxOracleStaleness !== after.maxOracleStaleness) notes.push(`maxOracleStaleness ${before.maxOracleStaleness} → ${after.maxOracleStaleness} (this cut)`);
  const [receiverKey, marketDataKey] = Object.keys(after.interfaces);
  if (after.interfaces[receiverKey] !== false) problems.push(`the Diamond still claims ${receiverKey}`);
  if (after.interfaces[marketDataKey] !== true) problems.push(`the Diamond does not claim ${marketDataKey}`);
  if (JSON.stringify(before.units) !== JSON.stringify(after.units)) problems.push(`collateral units changed ${JSON.stringify(before.units)} → ${JSON.stringify(after.units)}`);
  for (const symbol of Object.keys(before.accruedFees)) {
    const [was, now] = [BigInt(before.accruedFees[symbol]), BigInt(after.accruedFees[symbol])];
    if (now < was) problems.push(`accrued ${symbol} fees went DOWN ${was} → ${now}`);
    else if (now > was) notes.push(`accrued ${symbol} fees rose ${was} → ${now} (live settlement)`);
  }
  if (after.oracle.height < before.oracle.height) problems.push(`oracle height went DOWN ${before.oracle.height} → ${after.oracle.height}`);
  else if (after.oracle.height > before.oracle.height) notes.push(`oracle advanced ${before.oracle.height} → ${after.oracle.height} (block-indexer)`);
  else if (after.oracle.tipHash !== before.oracle.tipHash) notes.push("oracle tip replaced at the same height (reorg handled by the block-indexer)");
  for (const k of ["created", "resolved"]) {
    if (after.questions[k] < before.questions[k]) problems.push(`questions ${k} went DOWN ${before.questions[k]} → ${after.questions[k]}`);
    else if (after.questions[k] > before.questions[k]) notes.push(`questions ${k} ${before.questions[k]} → ${after.questions[k]} (live activity)`);
  }
  return { notes, problems };
}

async function verifyOnExplorer(address) {
  try {
    await hre.run("verify:verify", { address, constructorArguments: [] });
    console.log(`  ✔ verified ${address}`);
  } catch (err) {
    console.warn(`  ⚠ verification FAILED for ${address}: ${err.message} — verify manually (CR-HARDHAT-VERIFY)`);
  }
}

/** Deploy `name` or reuse `reuse`. Either way the address must carry exactly the compiled runtime code. */
async function deployOrReuse(name, { reuse, local, skipVerify, resumeEnv }) {
  if (reuse) {
    await linking.assertCode(name, reuse);
    console.log(`  Reusing ${name} at ${reuse} (bytecode matches this build)`);
    return reuse;
  }
  const c = await (await ethers.getContractFactory(name)).deploy();
  await c.deployed();
  if (!local) await c.deployTransaction.wait(2);
  await pollUntil(() => ethers.provider.getCode(c.address), (code) => code !== "0x", local);
  await linking.assertCode(name, c.address);
  console.log(`  Deployed ${name} at ${c.address}   (to resume: export ${resumeEnv}=${c.address})`);
  if (!skipVerify) await verifyOnExplorer(c.address);
  return c.address;
}

/**
 * Send the cut and the settings call by the chosen route. Through the Safe they are one MultiSend, so
 * both apply or neither does. Impersonated (a local network only) they are sent one after the other.
 */
async function sendCalls({ mode, cfg, chainId, owner, deployer, transactions, label, safeClient }) {
  if (mode === "safe") {
    const result = safeClient
      ? await safeClient.proposeAndExecute({ safeAddress: owner, transactions, label })
      : await proposeAndExecute({ safeAddress: owner, chainId, rpcUrl: process.env[cfg.rpcEnv], signerKey: process.env.PRIVATE_KEY, transactions, label });
    return { cutTxHash: result.executionTxHash, cutBlock: result.blockNumber, safeTxHash: result.safeTxHash };
  }
  if (mode !== "impersonate" && transactions.length > 1) throw new Error(`The ${mode} route cannot send ${transactions.length} calls in one transaction; the owner must be the Safe`);
  const sender = mode === "impersonate" ? await impersonate(owner) : deployer;
  let receipt;
  for (const tx of transactions) {
    receipt = await (await sender.sendTransaction(tx)).wait();
    if (receipt.status !== 1) throw new Error(`tx ${receipt.transactionHash} reverted`);
    console.log(`  tx ${receipt.transactionHash} (block ${receipt.blockNumber}, gas ${receipt.gasUsed.toString()})`);
  }
  return { cutTxHash: receipt.transactionHash, cutBlock: receipt.blockNumber, safeTxHash: null };
}

/**
 * @param {object} opts
 * @param {string}   [opts.diamond]
 * @param {object}   [opts.reuse]        { init, <facet key>: address } (default: the env variables)
 * @param {boolean}  [opts.skipVerify]
 * @param {boolean}  [opts.dryRun]
 * @param {boolean}  [opts.allowPendingMiningDuration]
 * @param {object}   [opts.scan]         { provider, blockTag, blocks } for the MiningDuration scan
 * @param {string}   [opts.recordDir]    rehearsal only: write the record here. On a local network with no
 *                                       recordDir nothing is written; a public network always records.
 * @param {object}   [opts.safeClient]   rehearsal only: { preflight, proposeAndExecute } against the fork
 * @param {Function} [opts.afterCut]     rehearsal hook: runs after the cut is mined, before the post-check
 */
async function runUpgrade(opts = {}) {
  const { cfg, chainId, diamond } = await resolveTarget(opts);
  const skipVerify = opts.skipVerify ?? (cfg.local || process.env.SKIP_VERIFY === "true");
  const dryRun = opts.dryRun ?? process.env.DRY_RUN === "true";
  const allowPending = opts.allowPendingMiningDuration ?? process.env.ALLOW_PENDING_MINING_DURATION === "true";
  const record = Boolean(opts.recordDir) || !cfg.local;
  const reuse = opts.reuse ?? { init: process.env[INIT_ENV], ...Object.fromEntries(FACETS.map((f) => [f.key, process.env[f.env]])) };

  const provenance = gitProvenance();
  if (provenance.dirty.length && !cfg.local) console.warn(`  ⚠ uncommitted changes under contracts/ or scripts/:\n    ${provenance.dirty.join("\n    ")}`);
  const build = await readCleanBuild();

  const [deployer] = await ethers.getSigners();
  const loupe = await ethers.getContractAt("IDiamondLoupe", diamond);
  const diamondCut = await ethers.getContractAt("IDiamondCut", diamond);
  const adminConfig = await ethers.getContractAt("AdminConfigFacet", diamond);
  const owner = await (await ethers.getContractAt("OwnershipFacet", diamond)).owner();
  const ownerIsContract = (await ethers.provider.getCode(owner)) !== "0x";

  console.log("==========================================================");
  console.log("  SCRUM-492 — CertiK round-2 fixes cut");
  console.log("==========================================================");
  console.log(`  Network:   ${cfg.name} (chainId ${chainId})`);
  console.log(`  Diamond:   ${diamond}`);
  console.log(`  Owner:     ${owner} (${ownerIsContract ? "contract — Safe" : "EOA"})`);
  console.log(`  Deployer:  ${deployer ? deployer.address : "(no PRIVATE_KEY)"}`);
  console.log(`  Code:      ${provenance.commit}${provenance.dirty.length ? " + UNCOMMITTED CHANGES" : ""}`);
  console.log(`  Build:     ${build.id} (clean: one build-info, ${build.sources} sources, solc ${build.solc})`);

  const plans = [];
  for (const spec of FACETS) plans.push(await planFacet(loupe, spec));
  for (const p of plans) console.log(`  ${p.name.padEnd(24)} Replace ${String(p.replace.length).padStart(2)}, Add ${p.add.length}, old ${p.oldFacets.join(", ") || "—"}`);
  const removal = await planRemoval(loupe);
  if (removal.selectors.every((s) => removal.previous[s.selector] === ethers.constants.AddressZero)) {
    throw new Error(`The Diamond no longer routes ${REMOVED.map((s) => s.name).join(", ")} — the cut looks applied already. Check the deployment record.`);
  }
  console.log(`  Remove:    ${REMOVED.map((s) => `${s.name} ${s.selector}`).join(", ")} from ${removal.facets.join(", ")}`);
  const refused = planProblems(plans, removal);
  if (refused.length) throw new Error(`The cut must move every selector of the ${FACETS.length} facets, add none and remove exactly the two receiver selectors. Refusing:\n    - ${refused.join("\n    - ")}`);

  // The cut assumes the Diamond runs the round-1 build today: every facet it leaves in place must already be this build's.
  const untouched = await codeNotFromThisBuild(loupe, new Set([...plans.flatMap((p) => p.oldFacets), ...removal.facets]));
  if (untouched.problems.length) throw new Error(`Facets this cut leaves in place do not run this build's code:\n    - ${untouched.problems.join("\n    - ")}\n  The Diamond is not at the round-1 build: find out what it runs before cutting.`);
  console.log(`  Code:      the ${Object.keys(untouched.matched).length} facets this cut leaves in place carry this build's code`);

  for (const [symbol, token] of Object.entries(COLLATERALS)) {
    if (!(await adminConfig.isAllowedCollateral(token))) throw new Error(`${symbol} ${token} is not allow-listed on ${diamond} — wrong Diamond?`);
  }
  const routingBefore = await readRouting(loupe);
  const stateBefore = await readState(diamond);
  console.log(`  Operator:  ${stateBefore.operator}, trading ${stateBefore.paused ? "PAUSED" : "not paused"}`);
  console.log(`  Fees:      receiver ${stateBefore.feeReceiver}, resolution ${stateBefore.resolutionFeeBps} bps, trading cap ${stateBefore.maxFeeRateBps} bps, accrued ${JSON.stringify(stateBefore.accruedFees)}`);
  console.log(`  ERC-165:   ${Object.entries(stateBefore.interfaces).map(([k, v]) => `${k} ${v}`).join(", ")}`);
  const setStaleness = stateBefore.maxOracleStaleness !== TARGET_MAX_ORACLE_STALENESS;
  console.log(`  Staleness: ${stateBefore.maxOracleStaleness} s${setStaleness ? ` → ${TARGET_MAX_ORACLE_STALENESS} s in the same Safe transaction` : " (already the target)"}`);
  console.log(`  Questions: created ${stateBefore.questions.created}, resolved ${stateBefore.questions.resolved}`);

  const scan = await pendingMiningDuration(diamond, stateBefore.oracle.height, opts.scan);
  const scanLine = `MiningDuration queues at heights ${scan.from}..${scan.to}: ${scan.found.length} question(s) still to resolve${scan.resolved.length ? `, ${scan.resolved.length} already resolved (voided) and skipped at settlement` : ""}`;
  if (scan.found.length && !allowPending) {
    throw new Error(`${scanLine}:\n    - ${scan.found.map((q) => `${q.conditionId} (start ${q.startBlockHeight}, ${q.blockCount} blocks, settles at ${q.settlementBlock})`).join("\n    - ")}\n  They resolve as before after the cut. Void them first (cancelCondition, then voidCondition: a voided market no longer counts here), or set ALLOW_PENDING_MINING_DURATION=true and tell CertiK.`);
  }
  console.log(`  Scan:      ${scanLine}${scan.found.length ? " — ALLOWED by ALLOW_PENDING_MINING_DURATION" : ""}`);

  const mode = await chooseRoute({ cfg, chainId, owner, deployer, minBalance: MIN_DEPLOYER_BALANCE, safeClient: opts.safeClient });
  console.log(`  Cut route: ${mode}`);
  console.log("==========================================================");

  if (dryRun) {
    console.log("\nDRY_RUN — stopping before any deployment or cut.");
    return { dryRun: true, diamond, owner, plans, removal, build, stateBefore, routingBefore, scan, setStaleness, untouched: untouched.matched };
  }

  console.log("\n--- Step 1: deploy ---");
  const deployOpts = { local: cfg.local, skipVerify };
  const facets = {};
  for (const spec of FACETS) facets[spec.key] = await deployOrReuse(spec.name, { ...deployOpts, reuse: reuse[spec.key], resumeEnv: spec.env });
  const init = await deployOrReuse(INIT_NAME, { ...deployOpts, reuse: reuse.init, resumeEnv: INIT_ENV });
  const runtime = {};
  for (const spec of FACETS) runtime[spec.key] = { bytes: build.contracts[spec.name].bytes, keccak: ethers.utils.keccak256(await ethers.provider.getCode(facets[spec.key])) };
  runtime.init = { bytes: build.contracts[INIT_NAME].bytes, keccak: ethers.utils.keccak256(await ethers.provider.getCode(init)) };

  const cut = plans.map((p) => ({ facetAddress: facets[p.key], action: FacetCutAction.Replace, functionSelectors: p.replace.map((s) => s.selector) }));
  cut.push({ facetAddress: ethers.constants.AddressZero, action: FacetCutAction.Remove, functionSelectors: REMOVED.map((s) => s.selector) });
  const initCalldata = (await ethers.getContractFactory(INIT_NAME)).interface.encodeFunctionData("init", []);
  const transactions = [{ to: diamond, data: diamondCut.interface.encodeFunctionData("diamondCut", [cut, init, initCalldata]) }];
  if (setStaleness) transactions.push({ to: diamond, data: adminConfig.interface.encodeFunctionData("setMaxOracleStaleness", [TARGET_MAX_ORACLE_STALENESS]) });
  const selectorCount = cut.reduce((n, c) => n + c.functionSelectors.length, 0);

  console.log(`\n--- Step 2: diamondCut (${cut.length} entries, ${selectorCount} selectors, Remove ${REMOVED.length}, _init ${INIT_NAME})${setStaleness ? ` + setMaxOracleStaleness(${TARGET_MAX_ORACLE_STALENESS})` : ""} ---`);
  const { cutTxHash, cutBlock, safeTxHash } = await sendCalls({ mode, cfg, chainId, owner, deployer, transactions, label: "SCRUM-492 CertiK round-2 fixes", safeClient: opts.safeClient });

  // Record first: whatever the post-check finds, the cut is on-chain and must be documented.
  const timestamp = new Date().toISOString();
  const recordFile = path.join(opts.recordDir || path.join(__dirname, "..", "..", "deployments", cfg.name), `scrum492-certik-round2-${timestamp.replace(/[:.]/g, "-")}.json`);
  const keptBuildInfo = recordFile.replace(/\.json$/, ".build-info.json.gz");
  const summary = {
    ticket: "SCRUM-492",
    findings: "CertiK round 2: DOE-16, 17, 18, 23, 25, 26, 27 (code)",
    network: cfg.name,
    chainId,
    diamond,
    owner,
    cutRoute: mode,
    gitCommit: provenance.commit,
    gitUncommitted: provenance.dirty,
    build: { id: build.id, solc: build.solc, sources: build.sources, sha256: build.sha256, kept: path.basename(keptBuildInfo) },
    facets,
    init: { address: init, calldata: initCalldata },
    removed: { selectors: REMOVED, facet: removal.facets[0] },
    maxOracleStaleness: { before: stateBefore.maxOracleStaleness, after: TARGET_MAX_ORACLE_STALENESS, setByThisCut: setStaleness },
    unchangedFacets: untouched.matched,
    runtime,
    cut: cut.map((c) => ({ ...c, action: Object.keys(FacetCutAction).find((k) => FacetCutAction[k] === c.action) })),
    calls: transactions.map((t) => t.data.slice(0, 10)),
    // Rollback: Replace each selector back to its previous facet; Add the removed ones back to removed.facet.
    previousRouting: Object.assign({}, removal.previous, ...plans.map((p) => p.previous)),
    cutTxHash,
    cutBlock,
    safeTxHash,
    preflight: { state: stateBefore, miningDurationScan: scan },
    postCheck: "pending",
    timestamp,
  };
  if (record) {
    writeRecord(recordFile, summary);
    console.log(`  Record written: ${path.relative(process.cwd(), recordFile)}`);
    // A later `hardhat clean` deletes artifacts/build-info, and a delta audit rebuilds from this.
    fs.writeFileSync(keptBuildInfo, zlib.gzipSync(fs.readFileSync(build.file)));
    console.log(`  Build-info kept: ${path.relative(process.cwd(), keptBuildInfo)}`);
  }
  if (opts.afterCut) await opts.afterCut();

  console.log("\n--- Step 3: post-check ---");
  const problems = [];
  // Public RPCs can answer from a lagging replica right after execution — poll before concluding anything.
  const wanted = Object.fromEntries([...plans.flatMap((p) => p.selectors.map((s) => [s.selector, facets[p.key].toLowerCase()])), ...REMOVED.map((s) => [s.selector, ethers.constants.AddressZero])]);
  const routingAfter = await pollUntil(() => readRouting(loupe), (r) => Object.entries(wanted).every(([sel, f]) => (r[sel] || ethers.constants.AddressZero) === f), cfg.local);
  for (const p of plans) {
    const wrong = p.selectors.filter((s) => routingAfter[s.selector] !== wanted[s.selector]);
    wrong.forEach((s) => problems.push(`${p.name}.${s.name} ${s.selector} routes to ${routingAfter[s.selector]}, expected ${facets[p.key]}`));
    console.log(`  ${wrong.length ? "✘" : "✔"} ${p.name}: ${p.selectors.length - wrong.length}/${p.selectors.length} selectors → ${facets[p.key]}`);
  }
  const stillRouted = [];
  for (const s of REMOVED) if ((await loupe.facetAddress(s.selector)) !== ethers.constants.AddressZero) stillRouted.push(s.name);
  if (stillRouted.length) problems.push(`still routed: ${stillRouted.join(", ")}`);
  else console.log(`  ✔ ${REMOVED.map((s) => s.name).join(" and ")} are no longer routed`);
  const movedOthers = routingDiff(routingBefore, routingAfter).filter((sel) => !(sel in wanted));
  if (movedOthers.length) problems.push(`selectors outside this cut moved: ${movedOthers.join(", ")}`);
  else console.log(`  ✔ the other ${Object.keys(routingAfter).length - plans.reduce((n, p) => n + p.selectors.length, 0)} selectors on the Diamond did not move`);
  for (const old of [...plans.flatMap((p) => p.oldFacets), ...removal.facets]) if (Object.values(routingAfter).includes(old)) problems.push(`the old facet ${old} still serves selectors`);
  const whole = await codeNotFromThisBuild(loupe);
  problems.push(...whole.problems);
  if (whole.problems.length === 0 && Object.keys(whole.matched).length === DIAMOND_FACETS.length) console.log(`  ✔ all ${DIAMOND_FACETS.length} facets behind the Diamond carry this build's code`);
  else if (whole.problems.length === 0) problems.push(`only ${Object.keys(whole.matched).length} of the ${DIAMOND_FACETS.length} facets were found behind the Diamond`);

  let before;
  try {
    before = await readState(diamond, cutBlock - 1);
  } catch (e) {
    console.warn(`  ⚠ historical read at block ${cutBlock - 1} failed (${e.message.slice(0, 80)}); comparing with the pre-flight state`);
    before = stateBefore;
  }
  const after = await pollUntil(() => readState(diamond), (s) => s.maxOracleStaleness === TARGET_MAX_ORACLE_STALENESS, cfg.local);
  const cmp = compareAroundCut(before, after);
  cmp.notes.forEach((n) => console.log(`  · ${n}`));
  problems.push(...cmp.problems);
  if (!cmp.problems.length) console.log(`  ✔ ERC-165 ${Object.entries(after.interfaces).map(([k, v]) => `${k} ${v}`).join(", ")}; staleness ${after.maxOracleStaleness} s; operator, pause flag, fee settings, units and domain unchanged; fees, oracle and question totals did not fall`);

  Object.assign(summary, { aroundCut: { before, after }, postCheck: problems.length ? { ok: false, problems, notes: cmp.notes } : { ok: true, notes: cmp.notes } });
  if (record) {
    writeRecord(recordFile, summary);
    console.log(`  Record updated with the post-check: ${path.relative(process.cwd(), recordFile)}`);
  }
  if (problems.length) {
    throw new Error(`The cut tx ${cutTxHash} is MINED, but the post-check found:\n    - ${problems.join("\n    - ")}\n  Re-check the loupe before assuming failure; the record has the previous routing.`);
  }

  console.log("\n==========================================================");
  console.log("  ✅ SCRUM-492 CertiK round-2 fixes cut applied");
  if (cfg.explorer) console.log(`  Cut tx:   ${cfg.explorer}/tx/${cutTxHash}`);
  if (safeTxHash && !opts.safeClient) console.log(`  Safe UI:  https://app.safe.global/transactions/history?safe=${safeNetworkPrefix(chainId)}:${owner}`);
  if (!cfg.local) {
    console.log("  Next:");
    console.log(`    1. cast call ${diamond} "facetAddress(bytes4)(address)" ${REMOVED[0].selector} --rpc-url <rpc>   must print 0x0`);
    console.log(`    2. cast call ${diamond} "getMaxOracleStaleness()(uint32)" --rpc-url <rpc>   must print ${TARGET_MAX_ORACLE_STALENESS}`);
    console.log("    3. commit the record and the kept build-info");
  }
  console.log("==========================================================\n");
  return { ...summary, recordFile: record ? recordFile : null, keptBuildInfo: record ? keptBuildInfo : null };
}

if (require.main === module) {
  runUpgrade()
    .then(() => process.exit(0))
    .catch((e) => {
      console.error("\n❌ SCRUM-492 CertiK round-2 cut failed:", e);
      process.exit(1);
    });
}

module.exports = {
  runUpgrade,
  FACETS,
  REMOVED,
  INIT_NAME,
  DIAMOND_FACETS,
  TARGET_MAX_ORACLE_STALENESS,
  RECEIVER_INTERFACE_ID,
  FacetCutAction,
  refuseMainnet,
  interfaceId,
  _test: { planProblems, pendingMiningDuration, readCleanBuild, compareAroundCut, codeNotFromThisBuild },
};
