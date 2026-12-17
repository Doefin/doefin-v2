/* global ethers */
/**
 * SCRUM-492 — ship the CertiK fixes (PR #42) to Base Sepolia.
 *
 * What changes on-chain, by finding:
 *   - DoefinV1BlockHeaderOracle: a difficulty period boundary needs
 *     the period's recorded start (DOE-02), with the owner-only recordPeriodStart for a seed that lacks
 *     it; median-time-past needs all 11 ancestor timestamps (DOE-05); difficulty markets resolve on the
 *     exact difficulty, not the rounded one (DOE-03).
 *   - ConditionalTokensFacet: a nested redeem or merge of a resolved condition pays the resolution fee,
 *     booked in the parent position (DOE-06), with collectPositionFees and getAccruedPositionFees;
 *     prepareCondition writes the managed condition record (DOE-04).
 *   - ConditionManagerFacet: oracle questions are recorded per condition, so voiding a condition takes
 *     its question out of the settlement queue (DOE-09) and settlement can find its cutoff (DOE-13).
 *   - OracleAdapterFacet: getTradingCutoffBlock (DOE-13).
 *   - SettlementFacet: a market stops settling once the oracle holds the block that decides it (DOE-13).
 *   - SignatureVerifierFacet: only a contract can register an order signer (DOE-07).
 *   - MarketDataFacet: getPositionInfo on a market of three or more outcomes (DOE-15).
 * The other findings (DOE-10, 11, 19, 21, 22) changed documentation only.
 *
 * The cut: every selector of the seven facets in FACETS moves to its new address. Exactly four are
 * added: recordPeriodStart, collectPositionFees, getAccruedPositionFees and getTradingCutoffBlock. The
 * script refuses any other plan. No _init.
 *
 * Nothing else changes. The other nine facets and the BlockHeaderUtils library compile to the same bytes
 * from this branch as from dev (checked 2026-12-17 with two clean builds). The pre-flight checks that
 * every facet the cut leaves in place carries exactly this build's code, and the post-check that the
 * whole Diamond does. The oracle facet links to the BlockHeaderUtils already deployed when that library
 * carries exactly this build's code; otherwise the script deploys a fresh one.
 *
 * Storage: one mapping appended to the AdminConfig namespace (accruedPositionFees, base + 7) and a new
 * namespace, doefin.question.storage. Nothing existing moves, so no migration. Conditions created before
 * the cut have no question record: they have no trading cutoff, and voiding one leaves its question in
 * the queue to be skipped at settlement as before.
 *
 * The oracle needs no extra step on a Diamond that has followed Bitcoin since before its current
 * difficulty period began: the period's first timestamp is already recorded. The pre-flight checks that,
 * and that the 11 timestamps behind the tip are recorded, and refuses otherwise. Without them the oracle
 * would stop at the next period boundary (DOE-02) or at the next header (DOE-05).
 *
 * Base Sepolia only. Base mainnet is refused by network name, chain ID and Diamond address: it is a
 * separate decision, after CertiK's final report.
 *
 * RUNBOOK (the live run is a separate decision)
 *
 *   1. Merge PR #42, and run from the merge commit, so the record names the code. In .env:
 *      BASE_SEPOLIA_RPC_ENDPOINT, ETHERSCAN_API_KEY, SAFE_ADDRESS=0x01249C1cCb65d67f6490D6FC45ee0592d5c3cC37
 *      and PRIVATE_KEY, which must be a signer on that Safe and pays for the deployments and the
 *      execution (1-of-1 when this was written, signer 0x4EB98f6284C41142f8bEc04Bdb08A75f37592894).
 *   2. npm run upgrade:scrum492:rehearse:sepolia
 *      Every check must PASS. Note the printed build id and the facets' runtime keccaks.
 *   3. DRY_RUN=true npm run upgrade:scrum492:baseSepolia
 *      Sends nothing. Confirm the plan (7 facets, Add 4), the old facets, the library it will link, and
 *      the same build id as step 2.
 *   4. npm run upgrade:scrum492:baseSepolia
 *      Deploys the seven facets, verifies them, then executes the cut through the Safe. A
 *      1-of-1 Safe signs and executes directly. Above a threshold of 1 it proposes through the Safe
 *      Transaction Service and waits for the other signers. It writes the record and the kept build-info
 *      under deployments/baseSepolia/ as soon as the cut is mined, and exits non-zero after that if the
 *      post-check finds a problem. To resume after a failure between deployment and cut, export the
 *      printed NEW_<FACET>_FACET_ADDRESS values (and BLOCK_HEADER_UTILS_ADDRESS if it deployed one).
 *   5. Confirm with a tool other than this script:
 *        cast call 0x2f03d47520fb8bc8aDAab392BF280D99De7cAe3f "facetAddress(bytes4)(address)" 0x33387700 \
 *          --rpc-url https://sepolia.base.org
 *      (getTradingCutoffBlock) must print facets.oracleAdapter from the record, and
 *        npm run oracle:status:baseSepolia
 *      must show the tip canonical with no lag once the block-indexer has submitted the next header.
 *   6. Commit the record and the build-info.
 *
 * ROLLBACK: the record's previousRouting has every selector of the cut. Replace each back to its previous
 * facet, and Remove the four whose previous facet is 0x0. The rehearsal applies exactly that and checks
 * the routing comes back. Fees booked in accruedPositionFees after the cut would stay in storage with no
 * code to collect them until the cut is reapplied; with the resolution fee at 0 nothing is booked.
 *
 * Why a clean build: compile scope changes the bytes for identical source, so a partial compile deploys
 * facets nobody can reproduce. The npm scripts clean first and run with --no-compile, and the pre-flight
 * refuses anything but one build-info that covers every source under contracts/ as it is on disk.
 *
 * Env:
 *   BASE_SEPOLIA_RPC_ENDPOINT
 *   SAFE_ADDRESS, PRIVATE_KEY                 Safe route (see upgrade-scrum559-market-orders.js)
 *   BLOCK_HEADER_UTILS_ADDRESS                optional, the library to link (default: the one on Base
 *                                             Sepolia); it must carry exactly this build's code
 *   NEW_<FACET>_FACET_ADDRESS (see FACETS)    optional, reuse a deployed facet of this exact build
 *   SKIP_VERIFY=true, DRY_RUN=true
 */

const hre = require("hardhat");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { safeNetworkPrefix } = require("../lib/safe-multisend.js");
const { networkConfig, resolveDiamond, BASE_MAINNET_DIAMOND, BASE_SEPOLIA_DIAMOND } = require("./upgrade-scrum521-oracle-reorg-underflow.js");
const { COLLATERALS, gitProvenance, chooseRoute, sendCut, impersonate, pollUntil, readRouting, routingDiff, writeRecord, _test: cleanBuild } = require("./upgrade-scrum559-market-orders.js");
const { _test: linking } = require("./upgrade-scrum214-hardening.js");

const FacetCutAction = { Add: 0, Replace: 1, Remove: 2 };
const BASE_MAINNET_CHAIN_ID = 8453;
const MAX_RUNTIME_BYTES = 24576; // EIP-170
const MIN_DEPLOYER_BALANCE = ethers.utils.parseEther("0.003"); // seven deployments and the Safe execution on Base
const DIFFICULTY_ADJUSTMENT_INTERVAL = 2016;
const MEDIAN_TIMESTAMPS = 11;
const LIBRARY = "BlockHeaderUtils";
/** The library the live oracle facet links to (SCRUM-214 record). Its code is this build's: reused. */
const SEPOLIA_BLOCK_HEADER_UTILS = "0x2524a6539cEF70393F1cedBE639848e754Bf54f9";
/** Every contract scripts/deploy-safe-owned.js puts behind the Diamond: the code it must run after the cut. */
const DIAMOND_FACETS = [
  "DiamondCutFacet", "DiamondLoupeFacet", "OwnershipFacet", "ERC1155Facet", "ERC1155ReceiverFacet", "ConditionalTokensFacet",
  "ConditionManagerFacet", "DoefinV1BlockHeaderOracle", "AccessControlFacet", "AdminConfigFacet", "MarketDataFacet",
  "OracleAdapterFacet", "SignatureVerifierFacet", "NonceManagerFacet", "SettlementFacet", "SettlementAdminFacet",
];

/** The facets this cut ships. `adds` are the only selectors allowed to be new; every other selector is replaced. */
const FACETS = [
  { key: "oracle", name: "DoefinV1BlockHeaderOracle", env: "NEW_ORACLE_FACET_ADDRESS", adds: ["recordPeriodStart"], linked: true, findings: "DOE-02, DOE-03, DOE-05" },
  { key: "conditionalTokens", name: "ConditionalTokensFacet", env: "NEW_CONDITIONAL_TOKENS_FACET_ADDRESS", adds: ["collectPositionFees", "getAccruedPositionFees"], findings: "DOE-04, DOE-06" },
  { key: "conditionManager", name: "ConditionManagerFacet", env: "NEW_CONDITION_MANAGER_FACET_ADDRESS", adds: [], findings: "DOE-09, DOE-13" },
  { key: "oracleAdapter", name: "OracleAdapterFacet", env: "NEW_ORACLE_ADAPTER_FACET_ADDRESS", adds: ["getTradingCutoffBlock"], findings: "DOE-13" },
  { key: "settlement", name: "SettlementFacet", env: "NEW_SETTLEMENT_FACET_ADDRESS", adds: [], findings: "DOE-13" },
  { key: "signatureVerifier", name: "SignatureVerifierFacet", env: "NEW_SIGNATURE_VERIFIER_FACET_ADDRESS", adds: [], findings: "DOE-07" },
  { key: "marketData", name: "MarketDataFacet", env: "NEW_MARKET_DATA_FACET_ADDRESS", adds: [], findings: "DOE-15" },
];
const ADDED = FACETS.flatMap((f) => f.adds);

// EIP-7201 slots: keccak256(abi.encode(uint256(keccak256(id)) - 1)) & ~0xff.
const namespaceSlot = (id) =>
  ethers.BigNumber.from(ethers.utils.keccak256(ethers.utils.defaultAbiCoder.encode(["uint256"], [ethers.BigNumber.from(ethers.utils.id(id)).sub(1)]))).and(
    ethers.BigNumber.from(2).pow(256).sub(256)
  );
const ADMIN_CONFIG_BASE = namespaceSlot("doefin.admin-config.storage");
const QUESTION_STORAGE_BASE = namespaceSlot("doefin.question.storage");
const ACCRUED_POSITION_FEES_OFFSET = 7; // LibAdminConfigStorage: the field this cut appends
const slotHex = (bn) => ethers.utils.hexZeroPad(bn.toHexString(), 32);

function refuseMainnet({ name, chainId, diamond }) {
  const hits = [];
  if (name === "base") hits.push(`network "${name}"`);
  if (chainId !== undefined && Number(chainId) === BASE_MAINNET_CHAIN_ID) hits.push(`chain ID ${BASE_MAINNET_CHAIN_ID}`);
  if (diamond && diamond.toLowerCase() === BASE_MAINNET_DIAMOND.toLowerCase()) hits.push(`Diamond ${BASE_MAINNET_DIAMOND}`);
  if (hits.length) throw new Error(`Refusing Base mainnet (${hits.join(", ")}). This script ships SCRUM-492 to Base Sepolia only.`);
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
  // One Diamond is in scope. A stale DIAMOND_ADDRESS leaking from .env must not redirect a live cut.
  if (!cfg.local && diamond.toLowerCase() !== BASE_SEPOLIA_DIAMOND.toLowerCase()) {
    throw new Error(`SCRUM-492 cuts only the Base Sepolia Diamond ${BASE_SEPOLIA_DIAMOND}, not ${diamond}. Is a stale DIAMOND_ADDRESS leaking from .env?`);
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
  for (const name of [LIBRARY, ...FACETS.map((f) => f.name)]) {
    const artifact = await hre.artifacts.readArtifact(name);
    cleanBuild.buildProblems({ buildInfoCount: files.length, info, artifact, onDisk, readSource: cleanBuild.readSource, compiler }).forEach((p) => problems.add(p));
    const bytes = (artifact.deployedBytecode.length - 2) / 2;
    if (bytes > MAX_RUNTIME_BYTES) problems.add(`${name} is ${bytes} bytes, over the ${MAX_RUNTIME_BYTES} byte limit`);
    // A linked facet's artifact holds __$…$__ placeholders where the library address goes: hash it with zeros there.
    const unlinked = artifact.deployedBytecode.replace(/__\$[0-9a-fA-F]{34}\$__/g, "0".repeat(40));
    contracts[name] = { bytes, initBytes: (artifact.bytecode.length - 2) / 2, unlinkedRuntimeKeccak: ethers.utils.keccak256(unlinked) };
  }
  if (problems.size) throw new Error(`Not a clean build:\n    - ${[...problems].join("\n    - ")}\n  ${remedy}`);
  return { id: info.id, file, solc: info.solcLongVersion, sources: Object.keys(info.input.sources).length, sha256: crypto.createHash("sha256").update(raw).digest("hex"), contracts };
}

/** The question namespace constant in the source must be the EIP-7201 slot of its id. */
function questionNamespaceProblem() {
  const source = fs.readFileSync(path.join(hre.config.paths.sources, "libraries", "LibQuestionStorage.sol"), "utf8");
  const match = source.match(/STORAGE_POSITION\s*=\s*(0x[0-9a-fA-F]{64})/);
  if (!match) return "LibQuestionStorage.STORAGE_POSITION not found in the source";
  return match[1].toLowerCase() === slotHex(QUESTION_STORAGE_BASE).toLowerCase() ? null : `LibQuestionStorage.STORAGE_POSITION ${match[1]} is not the EIP-7201 slot of doefin.question.storage (${slotHex(QUESTION_STORAGE_BASE)})`;
}

function selectorsOf(factory) {
  return Object.values(factory.interface.functions)
    .filter((f) => f.type === "function")
    .map((f) => ({ name: f.name, selector: factory.interface.getSighash(f).toLowerCase() }));
}

async function factoryFor(spec, library = ethers.constants.AddressZero) {
  return ethers.getContractFactory(spec.name, spec.linked ? { libraries: { [LIBRARY]: library } } : {});
}

/**
 * The facets the Diamond routes whose code is not this build's, identified by their selector sets.
 * `skip` holds addresses not checked: before the cut, the facets it replaces.
 */
async function codeNotFromThisBuild(loupe, library, skip = new Set()) {
  const byName = {};
  for (const name of DIAMOND_FACETS) {
    const factory = await ethers.getContractFactory(name, name === "DoefinV1BlockHeaderOracle" ? { libraries: { [LIBRARY]: library || ethers.constants.AddressZero } } : {});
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
      await linking.assertCode(name, address, name === "DoefinV1BlockHeaderOracle" ? { [LIBRARY]: library } : undefined);
      matched[name] = address;
    } catch (e) {
      problems.push(`${address} (${name}) does not carry this build's code`);
    }
  }
  return { problems, matched };
}

/** The library to link: BLOCK_HEADER_UTILS_ADDRESS, else the one on Base Sepolia, if it carries exactly this build's code. */
async function chooseLibrary(diamond, override) {
  const candidate = override || (diamond.toLowerCase() === BASE_SEPOLIA_DIAMOND.toLowerCase() ? SEPOLIA_BLOCK_HEADER_UTILS : null);
  if (!candidate) return null;
  try {
    await linking.assertCode(LIBRARY, candidate);
    return candidate;
  } catch (e) {
    if (override) throw e;
    console.warn(`  ⚠ ${LIBRARY} at ${candidate} does not carry this build's code; a fresh one will be deployed`);
    return null;
  }
}

/** Replace / Add plan for one facet, plus any selector the new ABI would strand on an old facet. */
async function planFacet(loupe, spec) {
  const selectors = selectorsOf(await factoryFor(spec));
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

/** How the plans differ from the planned cut. Empty means it is the planned cut. */
function planProblems(plans) {
  const problems = [];
  const seen = new Map();
  for (const p of plans) {
    const spec = FACETS.find((f) => f.key === p.key);
    const got = p.add.map((s) => s.name).sort().join(", ");
    const want = [...spec.adds].sort().join(", ");
    if (got !== want) problems.push(`${p.name}: Add is [${got}], expected [${want}]`);
    if (p.stranded.length) problems.push(`${p.name}: ${p.stranded.length} selector(s) on its old facet are not in the new ABI: ${p.stranded.map((s) => s.selector).join(", ")}`);
    if (p.oldFacets.length !== 1) problems.push(`${p.name}: its selectors sit on ${p.oldFacets.length} facets, expected one`);
    for (const s of p.selectors) {
      if (seen.has(s.selector)) problems.push(`${s.selector} is in both ${seen.get(s.selector)} and ${p.name}`);
      seen.set(s.selector, p.name);
    }
  }
  const oldFacets = plans.flatMap((p) => p.oldFacets);
  if (new Set(oldFacets).size !== oldFacets.length) problems.push("two facets of this cut sit on the same old facet");
  return problems;
}

/** What the cut must not change, and what live actors may only advance, read at one block when `blockTag` is given. */
async function readState(diamond, blockTag) {
  const o = blockTag === undefined ? {} : { blockTag };
  const at = (n) => ethers.getContractAt(n, diamond);
  const [admin, config, verifier, oracle, adapter] = await Promise.all(["SettlementAdminFacet", "AdminConfigFacet", "SignatureVerifierFacet", "IDoefinBlockHeaderOracle", "OracleAdapterFacet"].map(at));
  const [operator, paused, maxFeeRateBps, [feeReceiver, resolutionFeeBps], maxOracleStaleness, domainSeparator, height, tip, created, resolved] = await Promise.all([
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
    oracle: { height: height.toNumber(), tipHash: tip.blockHash, tipTimestamp: Number(tip.timestamp) },
    questions: { created: created.toNumber(), resolved: resolved.toNumber() },
  };
}

/**
 * Compare state around the cut. The cut has no _init, so it writes none of this. Only the owner Safe can
 * change a setting, while live actors (settlement, the block-indexer, market makers) can advance accrued
 * fees, the oracle and the question totals in the same window: a rise is noted, a fall is a problem.
 */
function compareAroundCut(before, after) {
  const notes = [];
  const problems = [];
  for (const k of ["operator", "paused", "maxFeeRateBps", "feeReceiver", "resolutionFeeBps", "maxOracleStaleness", "domainSeparator"]) {
    if (before[k] !== after[k]) problems.push(`${k} changed ${before[k]} → ${after[k]}`);
  }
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

/**
 * Oracle state the new rules need, read before the cut. DOE-02: the first timestamp of the tip's
 * difficulty period must be recorded, or the oracle stops at the next boundary. DOE-05: the 11 timestamps
 * behind the next header must be recorded, or the next submission reverts.
 */
async function oracleProblems(diamond) {
  const oracle = await ethers.getContractAt("IDoefinBlockHeaderOracle", diamond);
  const adapter = await ethers.getContractAt("OracleAdapterFacet", diamond);
  const height = (await oracle.getCurrentBlockHeight()).toNumber();
  if (height === 0) return { height, problems: ["the oracle is not initialised"] };
  const periodStart = height - (height % DIFFICULTY_ADJUSTMENT_INTERVAL);
  const periodStartTime = (await adapter.getBlockTimestamp(periodStart)).toNumber();
  const problems = [];
  if (periodStartTime === 0) {
    problems.push(
      `the first block of the current difficulty period (${periodStart}) has no recorded timestamp: after the cut the oracle would stop at ${periodStart + DIFFICULTY_ADJUSTMENT_INTERVAL} until the owner calls recordPeriodStart with that header`
    );
  }
  const missing = [];
  for (let i = 0; i < MEDIAN_TIMESTAMPS; i++) if ((await adapter.getBlockTimestamp(height - i)).toNumber() === 0) missing.push(height - i);
  if (missing.length) problems.push(`no recorded timestamp at ${missing.join(", ")}: after the cut the next header would revert BlockHeaderOracle_MissingAncestorTimestamp`);
  return { height, periodStart, periodStartTime, nextBoundary: periodStart + DIFFICULTY_ADJUSTMENT_INTERVAL, problems };
}

async function verifyOnExplorer(address, libraries) {
  try {
    await hre.run("verify:verify", { address, constructorArguments: [], ...(libraries ? { libraries } : {}) });
    console.log(`  ✔ verified ${address}`);
  } catch (err) {
    console.warn(`  ⚠ verification FAILED for ${address}: ${err.message} — verify manually (CR-HARDHAT-VERIFY)`);
  }
}

/** Deploy `name` or reuse `reuse`. Either way the address must carry exactly the compiled runtime code. */
async function deployOrReuse(name, { libraries, reuse, local, skipVerify, resumeEnv }) {
  if (reuse) {
    await linking.assertCode(name, reuse, libraries);
    console.log(`  Reusing ${name} at ${reuse} (bytecode matches this build)`);
    return reuse;
  }
  const factory = await ethers.getContractFactory(name, libraries ? { libraries } : {});
  const c = await factory.deploy();
  await c.deployed();
  if (!local) await c.deployTransaction.wait(2);
  await pollUntil(() => ethers.provider.getCode(c.address), (code) => code !== "0x", local);
  await linking.assertCode(name, c.address, libraries);
  console.log(`  Deployed ${name} at ${c.address}   (to resume: export ${resumeEnv}=${c.address})`);
  if (!skipVerify) await verifyOnExplorer(c.address, libraries);
  return c.address;
}

/**
 * @param {object} opts
 * @param {string}   [opts.diamond]
 * @param {object}   [opts.reuse]       { library, <facet key>: address } (default: the env variables)
 * @param {boolean}  [opts.skipVerify]
 * @param {boolean}  [opts.dryRun]
 * @param {string}   [opts.recordDir]   rehearsal only: write the record here. On a local network with no
 *                                      recordDir nothing is written; a public network always records.
 * @param {object}   [opts.safeClient]  rehearsal only: { preflight, proposeAndExecute } against the fork
 * @param {Function} [opts.afterCut]    rehearsal hook: runs after the cut is mined, before the post-check
 */
async function runUpgrade(opts = {}) {
  const { cfg, chainId, diamond } = await resolveTarget(opts);
  const skipVerify = opts.skipVerify ?? (cfg.local || process.env.SKIP_VERIFY === "true");
  const dryRun = opts.dryRun ?? process.env.DRY_RUN === "true";
  const record = Boolean(opts.recordDir) || !cfg.local;
  const reuse = opts.reuse ?? { library: process.env.BLOCK_HEADER_UTILS_ADDRESS, ...Object.fromEntries(FACETS.map((f) => [f.key, process.env[f.env]])) };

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
  console.log("  SCRUM-492 — CertiK fixes cut (PR #42)");
  console.log("==========================================================");
  console.log(`  Network:   ${cfg.name} (chainId ${chainId})`);
  console.log(`  Diamond:   ${diamond}`);
  console.log(`  Owner:     ${owner} (${ownerIsContract ? "contract — Safe" : "EOA"})`);
  console.log(`  Deployer:  ${deployer ? deployer.address : "(no PRIVATE_KEY)"}`);
  console.log(`  Code:      ${provenance.commit}${provenance.dirty.length ? " + UNCOMMITTED CHANGES" : ""}`);
  console.log(`  Build:     ${build.id} (clean: one build-info, ${build.sources} sources, solc ${build.solc})`);

  const plans = [];
  for (const spec of FACETS) plans.push(await planFacet(loupe, spec));
  for (const p of plans) console.log(`  ${p.name.padEnd(26)} Replace ${String(p.replace.length).padStart(2)}, Add ${p.add.length} (${p.add.map((s) => s.name).join(", ") || "—"}), old ${p.oldFacets.join(", ") || "—"}`);
  const addedRouted = plans.flatMap((p) => p.replace.filter((s) => ADDED.includes(s.name)));
  if (addedRouted.length === ADDED.length) throw new Error(`The Diamond already routes ${ADDED.join(", ")} — the cut looks applied already. Check the deployment record.`);
  const refused = planProblems(plans);
  if (refused.length) throw new Error(`The cut must move every selector of the ${FACETS.length} facets and add exactly ${ADDED.join(", ")}. Refusing:\n    - ${refused.join("\n    - ")}`);

  const existingLibrary = await chooseLibrary(diamond, reuse.library);
  if (reuse.oracle && !existingLibrary) throw new Error("NEW_ORACLE_FACET_ADDRESS is reused: set BLOCK_HEADER_UTILS_ADDRESS to the library it is linked to");
  console.log(`  Library:   ${existingLibrary ? `${LIBRARY} ${existingLibrary} (carries this build's code, linked as is)` : `${LIBRARY} to be deployed`}`);
  // The cut assumes the Diamond runs dev today: every facet it leaves in place must already be this build's.
  const untouched = await codeNotFromThisBuild(loupe, existingLibrary, new Set(plans.flatMap((p) => p.oldFacets)));
  if (untouched.problems.length) throw new Error(`Facets this cut leaves in place do not run this build's code:\n    - ${untouched.problems.join("\n    - ")}\n  The Diamond is not at dev: find out what it runs before cutting.`);
  console.log(`  Code:      the ${Object.keys(untouched.matched).length} facets this cut leaves in place carry this build's code`);

  const nsProblem = questionNamespaceProblem();
  if (nsProblem) throw new Error(nsProblem);
  const freshSlots = { [`AdminConfig base + ${ACCRUED_POSITION_FEES_OFFSET} (accruedPositionFees)`]: ADMIN_CONFIG_BASE.add(ACCRUED_POSITION_FEES_OFFSET), "doefin.question.storage base (records)": QUESTION_STORAGE_BASE };
  for (const [label, slot] of Object.entries(freshSlots)) {
    const raw = await ethers.provider.getStorageAt(diamond, slotHex(slot));
    if (!ethers.BigNumber.from(raw).isZero()) throw new Error(`${label} is not empty (${raw}): the new field would misread it`);
  }
  console.log("  Storage:   the appended AdminConfig field and the question namespace are empty");

  const oracleCheck = await oracleProblems(diamond);
  if (oracleCheck.problems.length) throw new Error(`The oracle is not ready for the new rules:\n    - ${oracleCheck.problems.join("\n    - ")}`);
  console.log(`  Oracle:    height ${oracleCheck.height}; period start ${oracleCheck.periodStart} recorded (${oracleCheck.periodStartTime}), next boundary ${oracleCheck.nextBoundary}; ${MEDIAN_TIMESTAMPS} timestamps behind the tip recorded`);

  for (const [symbol, token] of Object.entries(COLLATERALS)) {
    if (!(await adminConfig.isAllowedCollateral(token))) throw new Error(`${symbol} ${token} is not allow-listed on ${diamond} — wrong Diamond?`);
  }
  const routingBefore = await readRouting(loupe);
  const stateBefore = await readState(diamond);
  console.log(`  Operator:  ${stateBefore.operator}, trading ${stateBefore.paused ? "PAUSED" : "not paused"}`);
  console.log(`  Fees:      receiver ${stateBefore.feeReceiver}, resolution ${stateBefore.resolutionFeeBps} bps, trading cap ${stateBefore.maxFeeRateBps} bps, accrued ${JSON.stringify(stateBefore.accruedFees)}`);
  console.log(`  Questions: created ${stateBefore.questions.created}, resolved ${stateBefore.questions.resolved}`);

  const mode = await chooseRoute({ cfg, chainId, owner, deployer, minBalance: MIN_DEPLOYER_BALANCE, safeClient: opts.safeClient });
  console.log(`  Cut route: ${mode}`);
  console.log("==========================================================");

  if (dryRun) {
    console.log("\nDRY_RUN — stopping before any deployment or cut.");
    return { dryRun: true, diamond, owner, plans, build, stateBefore, routingBefore, oracleCheck, library: existingLibrary, untouched: untouched.matched };
  }

  console.log("\n--- Step 1: deploy ---");
  const deployOpts = { local: cfg.local, skipVerify };
  const library = existingLibrary || (await deployOrReuse(LIBRARY, { ...deployOpts, resumeEnv: "BLOCK_HEADER_UTILS_ADDRESS" }));
  const facets = {};
  for (const spec of FACETS) {
    facets[spec.key] = await deployOrReuse(spec.name, { ...deployOpts, libraries: spec.linked ? { [LIBRARY]: library } : undefined, reuse: reuse[spec.key], resumeEnv: spec.env });
  }
  const runtime = {};
  for (const spec of FACETS) runtime[spec.key] = { bytes: build.contracts[spec.name].bytes, keccak: ethers.utils.keccak256(await ethers.provider.getCode(facets[spec.key])) };

  const cut = [];
  for (const p of plans) {
    cut.push({ facetAddress: facets[p.key], action: FacetCutAction.Replace, functionSelectors: p.replace.map((s) => s.selector) });
    if (p.add.length) cut.push({ facetAddress: facets[p.key], action: FacetCutAction.Add, functionSelectors: p.add.map((s) => s.selector) });
  }
  const selectorCount = cut.reduce((n, c) => n + c.functionSelectors.length, 0);
  const transaction = { to: diamond, data: diamondCut.interface.encodeFunctionData("diamondCut", [cut, ethers.constants.AddressZero, "0x"]) };

  console.log(`\n--- Step 2: diamondCut (${cut.length} entries, ${selectorCount} selectors, Add ${ADDED.length}) ---`);
  const { cutTxHash, cutBlock, safeTxHash } = await sendCut({ mode, cfg, chainId, owner, deployer, transaction, label: "SCRUM-492 CertiK fixes", safeClient: opts.safeClient });

  // Record first: whatever the post-check finds, the cut is on-chain and must be documented.
  const timestamp = new Date().toISOString();
  const recordFile = path.join(opts.recordDir || path.join(__dirname, "..", "..", "deployments", cfg.name), `scrum492-certik-fixes-${timestamp.replace(/[:.]/g, "-")}.json`);
  const keptBuildInfo = recordFile.replace(/\.json$/, ".build-info.json.gz");
  const summary = {
    ticket: "SCRUM-492",
    findings: "CertiK DOE-02, 03, 04, 05, 06, 07, 09, 13, 15 (code); DOE-10, 11, 19, 21, 22 (documentation)",
    network: cfg.name,
    chainId,
    diamond,
    owner,
    cutRoute: mode,
    gitCommit: provenance.commit,
    gitUncommitted: provenance.dirty,
    build: { id: build.id, solc: build.solc, sources: build.sources, sha256: build.sha256, kept: path.basename(keptBuildInfo) },
    blockHeaderUtils: { address: library, deployedByThisCut: !existingLibrary },
    facets,
    unchangedFacets: untouched.matched,
    runtime,
    cut: cut.map((c) => ({ ...c, action: Object.keys(FacetCutAction).find((k) => FacetCutAction[k] === c.action) })),
    // Rollback: Replace each selector back to its previous facet; Remove the ones whose previous facet is 0x0.
    previousRouting: Object.assign({}, ...plans.map((p) => p.previous)),
    cutTxHash,
    cutBlock,
    safeTxHash,
    preflight: { state: stateBefore, oracle: oracleCheck },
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
  const wanted = Object.fromEntries(plans.flatMap((p) => p.selectors.map((s) => [s.selector, facets[p.key].toLowerCase()])));
  const routingAfter = await pollUntil(() => readRouting(loupe), (r) => Object.entries(wanted).every(([sel, f]) => r[sel] === f), cfg.local);
  for (const p of plans) {
    const wrong = p.selectors.filter((s) => routingAfter[s.selector] !== wanted[s.selector]);
    wrong.forEach((s) => problems.push(`${p.name}.${s.name} ${s.selector} routes to ${routingAfter[s.selector]}, expected ${facets[p.key]}`));
    console.log(`  ${wrong.length ? "✘" : "✔"} ${p.name}: ${p.selectors.length - wrong.length}/${p.selectors.length} selectors → ${facets[p.key]}`);
  }
  const movedOthers = routingDiff(routingBefore, routingAfter).filter((sel) => !wanted[sel]);
  if (movedOthers.length) problems.push(`selectors outside this cut moved: ${movedOthers.join(", ")}`);
  else console.log(`  ✔ the other ${Object.keys(routingAfter).length - Object.keys(wanted).length} selectors on the Diamond did not move`);
  for (const old of plans.flatMap((p) => p.oldFacets)) if (Object.values(routingAfter).includes(old)) problems.push(`the old facet ${old} still serves selectors`);
  const whole = await codeNotFromThisBuild(loupe, library);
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
  const after = await readState(diamond);
  const cmp = compareAroundCut(before, after);
  cmp.notes.forEach((n) => console.log(`  · ${n}`));
  problems.push(...cmp.problems);
  if (!cmp.problems.length) console.log("  ✔ operator, pause flag, fee settings, units, domain and staleness limit unchanged; fees, oracle and question totals did not fall");

  // The new code answers: the added views, and the median that DOE-05 now computes from 11 recorded timestamps.
  const adapter = await ethers.getContractAt("OracleAdapterFacet", diamond);
  const ctf = await ethers.getContractAt("ConditionalTokensFacet", diamond);
  const oracle = await ethers.getContractAt("IDoefinBlockHeaderOracle", diamond);
  try {
    const [cutoff, booked, median] = await Promise.all([adapter.getTradingCutoffBlock(ethers.constants.HashZero), ctf.getAccruedPositionFees(0), oracle.medianBlockTime()]);
    if (!cutoff.isZero() || !booked.isZero() || median.isZero()) problems.push(`new views answered cutoff ${cutoff}, booked fees ${booked}, median ${median}`);
    else console.log(`  ✔ getTradingCutoffBlock and getAccruedPositionFees answer 0; medianBlockTime ${median}`);
  } catch (e) {
    problems.push(`a new view reverted: ${e.message.slice(0, 160)}`);
  }

  Object.assign(summary, { aroundCut: { before, after }, postCheck: problems.length ? { ok: false, problems, notes: cmp.notes } : { ok: true, notes: cmp.notes } });
  if (record) {
    writeRecord(recordFile, summary);
    console.log(`  Record updated with the post-check: ${path.relative(process.cwd(), recordFile)}`);
  }
  if (problems.length) {
    throw new Error(`The cut tx ${cutTxHash} is MINED, but the post-check found:\n    - ${problems.join("\n    - ")}\n  Re-check the loupe before assuming failure; the record has the previous routing.`);
  }

  console.log("\n==========================================================");
  console.log("  ✅ SCRUM-492 CertiK fixes cut applied");
  if (cfg.explorer) console.log(`  Cut tx:   ${cfg.explorer}/tx/${cutTxHash}`);
  if (safeTxHash && !opts.safeClient) console.log(`  Safe UI:  https://app.safe.global/transactions/history?safe=${safeNetworkPrefix(chainId)}:${owner}`);
  if (!cfg.local) {
    console.log("  Next:");
    console.log(`    1. cast call ${diamond} "facetAddress(bytes4)(address)" ${plans.find((p) => p.key === "oracleAdapter").add[0].selector} --rpc-url <rpc>   must print ${facets.oracleAdapter}`);
    console.log("    2. npm run oracle:status:baseSepolia once the block-indexer has submitted the next header");
    console.log("    3. commit the record and the kept build-info");
  }
  console.log("==========================================================\n");
  return { ...summary, recordFile: record ? recordFile : null, keptBuildInfo: record ? keptBuildInfo : null };
}

if (require.main === module) {
  runUpgrade()
    .then(() => process.exit(0))
    .catch((e) => {
      console.error("\n❌ SCRUM-492 CertiK fixes cut failed:", e);
      process.exit(1);
    });
}

module.exports = {
  runUpgrade,
  FACETS,
  ADDED,
  LIBRARY,
  FacetCutAction,
  refuseMainnet,
  impersonate,
  readRouting,
  routingDiff,
  SEPOLIA_BLOCK_HEADER_UTILS,
  DIAMOND_FACETS,
  _test: { planProblems, oracleProblems, questionNamespaceProblem, readCleanBuild, compareAroundCut, codeNotFromThisBuild, slots: { ADMIN_CONFIG_BASE, QUESTION_STORAGE_BASE, ACCRUED_POSITION_FEES_OFFSET } },
};
