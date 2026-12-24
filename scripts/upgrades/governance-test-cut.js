/* global ethers */
/**
 * SCRUM-492 — the first upgrade through the governance setup (DOE-01, DOE-14), on Base Sepolia.
 *
 * Since block 75653588 the Diamond's owner is the AccessManager, and only the 2-of-3 owner Safe may
 * schedule a diamondCut, which then waits the 3-hour delay. This script sends a cut that changes
 * nothing through that path, so the path itself is tested before a real upgrade depends on it:
 * MarketDataFacet's selectors move to a freshly deployed copy of the same bytecode. MarketDataFacet only
 * has views, so even a mistake here could not move a token or change state.
 *
 * Run 1: pre-flight, deploy the copy (or reuse NEW_MARKET_DATA_FACET_ADDRESS), then one owner Safe
 *        transaction that schedules the cut on the manager. On a 2-of-3 Safe this script signs with
 *        PRIVATE_KEY and proposes it; a second owner confirms it in the Safe app, then this script
 *        executes it. The manager emits OperationScheduled with the whole cut.
 * Run 2: after the delay, the same command with NEW_MARKET_DATA_FACET_ADDRESS set (the cut must be the
 *        same calldata). A second owner Safe transaction calls execute on the manager, again with a
 *        second confirmation. Then the post-check.
 *
 * Pre-flight (nothing is sent until all of it passes): Base Sepolia only; the owner is the manager of
 * the latest setup record; a clean build; every facet the Diamond routes carries exactly this build's
 * code; MarketDataFacet's routed selectors are exactly its ABI; at least one registered market to read
 * the views on (the newest five, scanned back to the Diamond's creation, a few minutes on Base
 * Sepolia); the copy carries exactly its code.
 * Post-check: the eight selectors route to the copy and nothing else moved; the whole Diamond is still
 * this build's code; every MarketDataFacet view returns the same as before for the sampled markets.
 * Each stage writes deployments/<network>/scrum492-governance-test-cut-<timestamp>.json.
 *
 * Env:
 *   PRIVATE_KEY                      an owner of the owner Safe; pays for the deployment and the Safe executions
 *   BASE_SEPOLIA_RPC_ENDPOINT, ETHERSCAN_API_KEY
 *   NEW_MARKET_DATA_FACET_ADDRESS    run 2, and any resume after the deployment
 *   SKIP_VERIFY=true, DRY_RUN=true   DRY_RUN prints the Safe transaction and sends nothing
 *
 * Usage:
 *   npm run staging:rehearse:sepolia            on a fork, every step of both runs (scripts/staging/rehearse-staging-fork.js)
 *   DRY_RUN=true npm run governance:test-cut:baseSepolia
 *   npm run governance:test-cut:baseSepolia     run 1, then run 2 after the delay
 */
const hre = require("hardhat");
const fs = require("fs");
const path = require("path");
const { ownerCalls, reportPending } = require("../lib/owner-call.js");
const { networkConfig, BASE_SEPOLIA_DIAMOND } = require("./upgrade-scrum521-oracle-reorg-underflow.js");
const { gitProvenance, pollUntil, readRouting, routingDiff, writeRecord, _test: cleanBuild } = require("./upgrade-scrum559-market-orders.js");
const { _test: linking } = require("./upgrade-scrum214-hardening.js");
const { refuseMainnet, FacetCutAction, _test: round2 } = require("./upgrade-scrum492-certik-round2.js");
const op = require("../governance/operation.js");

const FACET = "MarketDataFacet";
const REUSE_ENV = "NEW_MARKET_DATA_FACET_ADDRESS";
const BASE_SEPOLIA_CHAIN_ID = 84532;
const SAMPLE_MARKETS = 5;

const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const sorted = (xs) => xs.map((x) => x.toLowerCase()).sort();

/** The clean build, refused unless it is one build-info covering every source on disk. */
async function readCleanBuild() {
  const remedy = "Run: npx hardhat clean && npx hardhat compile (the npm script does this), then run with --no-compile.";
  const dir = path.join(hre.config.paths.artifacts, "build-info");
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".json")) : [];
  if (files.length !== 1) throw new Error(`Not a clean build: ${files.length} build-info files. ${remedy}`);
  const info = JSON.parse(fs.readFileSync(path.join(dir, files[0])));
  const artifact = await hre.artifacts.readArtifact(FACET);
  const problems = cleanBuild.buildProblems({ buildInfoCount: files.length, info, artifact, onDisk: cleanBuild.listSources(), readSource: cleanBuild.readSource, compiler: cleanBuild.configuredCompiler() });
  if (problems.length) throw new Error(`Not a clean build:\n    - ${problems.join("\n    - ")}\n  ${remedy}`);
  return { id: info.id, solc: info.solcLongVersion, sources: Object.keys(info.input.sources).length, runtimeKeccak: ethers.utils.keccak256(artifact.deployedBytecode) };
}

/** The first block at which `address` has code (binary search on an archive endpoint). */
async function creationBlock(address, provider = ethers.provider) {
  let lo = 0;
  let hi = await provider.getBlockNumber();
  if ((await provider.getCode(address, hi)) === "0x") throw new Error(`${address} has no code`);
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if ((await provider.getCode(address, mid)) === "0x") lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Up to SAMPLE_MARKETS registered markets, newest first, to compare the views before and after. */
async function sampleMarkets(diamond, { fromBlock, provider = ethers.provider }) {
  const topic = ethers.utils.id("PositionPairsRegistered(bytes32,address,bytes32,uint256[],uint256[])");
  const iface = new ethers.utils.Interface(["event PositionPairsRegistered(bytes32 indexed conditionId, address indexed collateralToken, bytes32 parentCollectionId, uint256[] positionIds, uint256[] partitions)"]);
  const latest = await provider.getBlockNumber();
  const found = [];
  let step = 50_000;
  for (let to = latest; to >= fromBlock && found.length < SAMPLE_MARKETS; ) {
    const from = Math.max(fromBlock, to - step + 1);
    let logs;
    try {
      logs = await provider.getLogs({ address: diamond, topics: [topic], fromBlock: from, toBlock: to });
    } catch (e) {
      if (step <= 200) throw e;
      step = Math.floor(step / 5);
      continue;
    }
    for (const l of logs.reverse()) {
      let e;
      try {
        e = iface.parseLog(l);
      } catch {
        continue; // the event's indexing differs from this ABI: not a sample
      }
      if (found.length < SAMPLE_MARKETS && !found.some((m) => m.conditionId === e.args.conditionId)) found.push({ conditionId: e.args.conditionId, positionIds: e.args.positionIds.map(String) });
    }
    to = from - 1;
  }
  return found;
}

/** Every MarketDataFacet view, for the sampled markets: equal before and after a cut that changes nothing. */
async function readViews(diamond, markets) {
  const md = await ethers.getContractAt(FACET, diamond);
  const call = async (fn, ...args) => {
    try {
      return JSON.stringify(await md[fn](...args), (k, v) => (v && v.type === "BigNumber" ? BigInt(v.hex).toString() : v));
    } catch (e) {
      return `revert ${e.errorName || e.reason || e.code}`;
    }
  };
  const out = {};
  for (const m of markets) {
    out[`getMarketsByCondition(${m.conditionId})`] = await call("getMarketsByCondition", m.conditionId);
    for (const id of m.positionIds) {
      for (const fn of ["getMarketMetadata", "getCollateralToken", "getCollateralUnit", "getConditionId", "getComplement", "getPositionInfo"]) {
        if (md.interface.functions[Object.keys(md.interface.functions).find((s) => s.startsWith(`${fn}(`))]) out[`${fn}(${id})`] = await call(fn, id);
      }
    }
  }
  return out;
}

/**
 * DRY_RUN before the copy exists: ownerCalls would check the cut "if executed now" against an address
 * with no code yet. Instead the cut is simulated from the manager with the copy's bytecode put at its
 * future address (an eth_call state override), and the schedule from the owner Safe. Sends nothing.
 */
async function dryRunUndeployed({ diamond, owner, safeAddress, cut, newFacet, selectors }) {
  const managerIface = new ethers.utils.Interface([
    "function schedule(address target, bytes data, uint48 when) returns (bytes32 operationId, uint32 nonce)",
    "function hashOperation(address caller, address target, bytes data) view returns (bytes32)",
    "function canCall(address caller, address target, bytes4 selector) view returns (bool immediate, uint32 delay)",
  ]);
  const cutData = new ethers.utils.Interface(["function diamondCut((address,uint8,bytes4[])[],address,bytes)"]).encodeFunctionData("diamondCut", [cut, ethers.constants.AddressZero, "0x"]);
  const call = async (label, tx, override) => {
    try {
      return await ethers.provider.send("eth_call", override ? [tx, "latest", override] : [tx, "latest"]);
    } catch (e) {
      throw new Error(`Nothing was sent; ${label} would revert: ${String(e.error?.data?.data || e.error?.data || e.data || e.message).slice(0, 200)}`);
    }
  };
  const runtime = (await hre.artifacts.readArtifact(FACET)).deployedBytecode;
  await call(`the cut from the manager ${owner}, with the copy's code at ${newFacet}`, { from: owner, to: diamond, data: cutData }, { [newFacet]: { code: runtime } });
  const [immediate, delay] = managerIface.decodeFunctionResult("canCall", await call("canCall", { to: owner, data: managerIface.encodeFunctionData("canCall", [safeAddress, diamond, cutData.slice(0, 10)]) }));
  if (immediate || Number(delay) === 0) throw new Error(`diamondCut is ${immediate ? "immediate" : "not allowed"} for ${safeAddress} on the manager ${owner}: expected a delay`);
  const scheduleData = managerIface.encodeFunctionData("schedule", [diamond, cutData, 0]);
  await call(`the schedule from the owner Safe ${safeAddress}`, { from: safeAddress, to: owner, data: scheduleData });
  const [operationId] = managerIface.decodeFunctionResult("hashOperation", await call("hashOperation", { to: owner, data: managerIface.encodeFunctionData("hashOperation", [safeAddress, diamond, cutData]) }));
  console.log(`  ✔ simulated: the cut from the manager (the copy's code put at ${newFacet}), and the schedule from the owner Safe`);
  console.log(`  Run 1 will send one owner Safe transaction, delay ${Number(delay) / 3600} h:`);
  console.log(`    to:   ${owner} (the AccessManager)`);
  console.log(`    data: ${scheduleData}`);
  console.log(`    operation id ${operationId}`);
  console.log("  DRY_RUN — nothing sent, nothing deployed.");
  return { stage: "dry-run", newFacet, operationId, selectors, scheduleData, delay: Number(delay), problems: [] };
}

async function runTestCut(opts = {}) {
  const cfg = networkConfig();
  const chainId = Number((await ethers.provider.getNetwork()).chainId);
  refuseMainnet({ name: cfg.name, chainId });
  if (!cfg.local && chainId !== BASE_SEPOLIA_CHAIN_ID) throw new Error(`Base Sepolia only; this RPC serves chain ${chainId}`);
  const diamond = opts.diamond || BASE_SEPOLIA_DIAMOND;
  refuseMainnet({ name: cfg.name, chainId, diamond });
  if (!cfg.local && !same(diamond, BASE_SEPOLIA_DIAMOND)) throw new Error(`This test cut is for the Base Sepolia Diamond ${BASE_SEPOLIA_DIAMOND} only, not ${diamond}`);
  const dryRun = opts.dryRun ?? process.env.DRY_RUN === "true";
  const skipVerify = cfg.local || opts.skipVerify || process.env.SKIP_VERIFY === "true";
  const reuse = opts.reuse ?? process.env[REUSE_ENV];
  const recordDir = opts.recordDir || path.join(hre.config.paths.root, "deployments", cfg.name);
  const [signer] = await ethers.getSigners();
  const loupe = await ethers.getContractAt("DiamondLoupeFacet", diamond);

  // ---- pre-flight ---------------------------------------------------------------------------------
  console.log("--- Pre-flight ---");
  const git = gitProvenance();
  if (!cfg.local && git.dirty.length) throw new Error(`Uncommitted changes under contracts/ or scripts/ — commit them so the record names the code:\n    ${git.dirty.join("\n    ")}`);
  const owner = await (await ethers.getContractAt("OwnershipFacet", diamond)).owner();
  const setup = op.latestSetupRecord(recordDir);
  const safeAddress = opts.safeAddress || (setup && same(setup.manager, owner) ? setup.ownerSafe.address : null);
  if (!safeAddress) throw new Error(`The owner ${owner} is not the manager of a setup record under ${recordDir}: this cut tests the governance route only`);
  const build = await readCleanBuild();
  const before = await round2.codeNotFromThisBuild(loupe);
  if (before.problems.length) throw new Error(`The Diamond does not run this build:\n    - ${before.problems.join("\n    - ")}`);
  const factory = await ethers.getContractFactory(FACET);
  const abiSelectors = sorted(Object.values(factory.interface.functions).map((f) => factory.interface.getSighash(f)));
  const oldFacet = (await loupe.facetAddress(abiSelectors[0])).toLowerCase();
  const routed = sorted(await loupe.facetFunctionSelectors(oldFacet));
  if (routed.join() !== abiSelectors.join()) throw new Error(`${oldFacet} routes ${routed.length} selectors, not exactly ${FACET}'s ${abiSelectors.length}`);
  console.log(`  Owner ${owner} is the manager; owner Safe ${safeAddress}; build ${build.id} (${build.sources} sources); all ${Object.keys(before.matched).length} facets carry it`);
  console.log(`  ${FACET} today: ${oldFacet}, ${routed.length} selectors`);
  let markets = opts.markets;
  if (!markets) {
    const sampleProvider = opts.sampleProvider || ethers.provider;
    const fromBlock = opts.sampleFromBlock ?? (await creationBlock(diamond, sampleProvider));
    console.log(`  Sampling registered markets back to block ${fromBlock} ...`);
    markets = await sampleMarkets(diamond, { fromBlock, provider: sampleProvider });
  }
  if (!markets.length) throw new Error(`No registered market on ${diamond} to compare ${FACET}'s views on: the post-check would compare nothing`);

  // ---- the copy -----------------------------------------------------------------------------------
  let newFacet;
  if (reuse) {
    await linking.assertCode(FACET, reuse);
    newFacet = ethers.utils.getAddress(reuse);
    console.log(`  Reusing ${FACET} copy ${newFacet} (bytecode matches this build)`);
  } else if (same(oldFacet, ethers.constants.AddressZero)) {
    throw new Error(`${FACET} is not routed`);
  } else if (dryRun) {
    newFacet = ethers.utils.getContractAddress({ from: signer.address, nonce: await signer.getTransactionCount() });
    console.log(`  DRY_RUN — would deploy the ${FACET} copy at ${newFacet}`);
  } else {
    const c = await factory.deploy();
    await c.deployed();
    if (!cfg.local) await c.deployTransaction.wait(2);
    await pollUntil(() => ethers.provider.getCode(c.address), (code) => code !== "0x", cfg.local);
    await linking.assertCode(FACET, c.address);
    newFacet = c.address;
    console.log(`  Deployed the ${FACET} copy at ${newFacet} (tx ${c.deployTransaction.hash})   to resume or for run 2: export ${REUSE_ENV}=${newFacet}`);
    if (!skipVerify) {
      try {
        await hre.run("verify:verify", { address: newFacet, constructorArguments: [] });
      } catch (e) {
        console.warn(`  ⚠ verification failed for ${newFacet}: ${e.message.slice(0, 200)} — verify it by hand`);
      }
    }
  }
  if (same(newFacet, oldFacet)) throw new Error(`${newFacet} already serves ${FACET}: nothing to test`);

  // ---- the cut, through the manager ---------------------------------------------------------------
  const cut = [[newFacet, FacetCutAction.Replace, abiSelectors]];
  const routingBefore = await readRouting(loupe);
  const viewsBefore = await readViews(diamond, markets);
  console.log(`  Views read for ${markets.length} sampled market(s): ${Object.keys(viewsBefore).length} calls`);
  if (dryRun && !reuse) return dryRunUndeployed({ diamond, owner, safeAddress, cut, newFacet, selectors: abiSelectors });
  const [result] = await ownerCalls({ diamond, calls: [{ fn: "diamondCut", args: [cut, ethers.constants.AddressZero, "0x"] }], label: `SCRUM-492 governance test cut: ${FACET} → ${newFacet}`, dryRun, safeAddress, safeClient: opts.safeClient, ledgerFile: opts.ledgerFile });
  const record = {
    ticket: "SCRUM-492",
    findings: ["DOE-01", "DOE-14"],
    purpose: `A cut that changes nothing (${FACET} → a byte-identical copy), through the AccessManager and the owner Safe`,
    network: cfg.name,
    chainId,
    diamond,
    owner,
    ownerSafe: safeAddress,
    git,
    build,
    oldFacet,
    newFacet,
    selectors: abiSelectors,
    sampledMarkets: markets.map((m) => m.conditionId),
    operationId: result.operationId,
    stage: result.status,
    executableAt: result.executableAt ?? null,
    txHash: result.txHash ?? null,
    block: result.receipt?.blockNumber ?? null,
  };
  if (result.status !== "done") {
    if (result.status !== "dry-run") writeRecord(path.join(recordDir, `scrum492-governance-test-cut-${new Date().toISOString().replace(/[:.]/g, "-")}.json`), record);
    reportPending([result]);
    if (result.status !== "dry-run") console.log(`     Run 2: ${REUSE_ENV}=${newFacet} npm run governance:test-cut:baseSepolia`);
    return { ...record, problems: [] };
  }

  // ---- post-check ---------------------------------------------------------------------------------
  console.log("--- Post-check ---");
  const problems = [];
  await pollUntil(() => loupe.facetAddress(abiSelectors[0]), (a) => same(a, newFacet), cfg.local);
  const routingAfter = await readRouting(loupe);
  const moved = routingDiff(routingBefore, routingAfter);
  const movedOk = moved.join() === abiSelectors.join() && moved.every((sel) => same(routingBefore[sel], oldFacet) && same(routingAfter[sel], newFacet));
  if (!movedOk) problems.push(`routing changed for ${moved.length} selectors, expected exactly ${FACET}'s ${abiSelectors.length} from ${oldFacet} to ${newFacet}: ${moved.map((sel) => `${sel} ${routingBefore[sel]} → ${routingAfter[sel]}`).join(", ").slice(0, 500)}`);
  const after = await round2.codeNotFromThisBuild(loupe);
  if (after.problems.length) problems.push(...after.problems);
  const viewsAfter = await readViews(diamond, markets);
  const changed = Object.keys(viewsBefore).filter((k) => viewsBefore[k] !== viewsAfter[k]);
  if (changed.length) problems.push(`${changed.length} view result(s) changed: ${changed.slice(0, 3).join(", ")}`);
  Object.assign(record, { postCheck: problems.length ? { passed: false, problems } : { passed: true, selectorsMoved: moved.length, facetsMatched: Object.keys(after.matched).length, viewsCompared: Object.keys(viewsAfter).length } });
  writeRecord(path.join(recordDir, `scrum492-governance-test-cut-${new Date().toISOString().replace(/[:.]/g, "-")}.json`), record);
  if (problems.length) {
    console.error(`  ✘ post-check:\n    - ${problems.join("\n    - ")}`);
    if (!opts.noExit) process.exitCode = 1;
  } else {
    console.log(`  ✔ ${moved.length} selectors moved ${oldFacet} → ${newFacet}, nothing else; all ${Object.keys(after.matched).length} facets carry this build; ${Object.keys(viewsAfter).length} views unchanged`);
  }
  return { ...record, problems };
}

if (require.main === module) {
  runTestCut()
    .then(() => process.exit(process.exitCode || 0))
    .catch((e) => {
      console.error(e);
      process.exit(1);
    });
}

module.exports = { runTestCut, FACET, REUSE_ENV, sampleMarkets, readViews, creationBlock };
