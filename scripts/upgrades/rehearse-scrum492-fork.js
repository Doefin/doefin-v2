/* global ethers */
/**
 * SCRUM-492 — the CertiK fixes cut (PR #42) and its rollback, rehearsed on a local fork of Base Sepolia.
 *
 * Applies upgrade-scrum492-certik-fixes.js to the live state, through the real owner Safe's
 * execTransaction with its owners impersonated, then exercises every fix on that state. Checks, in order:
 *   - the refusals: Base mainnet; a cut plan other than the seven facets with exactly the four adds; a
 *     Diamond that already routes an added selector; an oracle missing its period-start timestamp or one
 *     of the 11 timestamps behind its tip; a non-empty new storage slot; a facet the cut leaves in place
 *     that does not carry this build's code. Each refuses before anything is sent;
 *   - before the cut, on the live code: real Bitcoin headers are accepted, a limit order is half filled,
 *     a difficulty market is created, an EOA can register an order signer, prepareCondition leaves no
 *     condition record, and getPositionInfo reverts on a market of three outcomes;
 *   - the cut: the record, the kept build-info, the library reused, the nine facets left in place, a
 *     header submitted between the cut and the post-check, and a second run refusing;
 *   - after the cut, one check per finding: DOE-02 recordPeriodStart (with the real header of the
 *     current period's first block, from mempool.space); DOE-05 a missing ancestor timestamp stops the
 *     median and the next header; DOE-13 the trading cutoff of a market created after the cut, none for
 *     one created before; DOE-09 voiding takes a recorded question out of its queue; DOE-06 the nested
 *     resolution fee, its owner-only collection and its withdrawal; DOE-07 only a contract registers an
 *     order signer; DOE-04 prepareCondition writes the record; DOE-15 getPositionInfo on three outcomes.
 *     Settlement still works on all three paths, and the half-filled order completes;
 *   - the rollback built from the record's previousRouting restores the routing exactly.
 * DOE-03 (exact difficulty at resolution) needs headers Bitcoin has not mined yet: the unit tests cover it.
 *
 * Run:  npm run upgrade:scrum492:rehearse:sepolia
 * Needs BASE_SEPOLIA_RPC_ENDPOINT. The fork block is chosen so that the forked oracle is 4 to 16 headers
 * behind the live one, and those real headers, read from the live oracle, are submitted on the fork.
 * FORK_BLOCK_NUMBER pins it. Never sends anything to a live network and writes nothing under
 * deployments/: the record goes to a temp dir, is read back, then removed.
 */

const hre = require("hardhat");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");
const { runUpgrade, FACETS, ADDED, FacetCutAction, refuseMainnet, impersonate, readRouting, routingDiff, SEPOLIA_BLOCK_HEADER_UTILS, DIAMOND_FACETS, _test } = require("./upgrade-scrum492-certik-fixes.js");
const { COLLATERALS } = require("./upgrade-scrum559-market-orders.js");
const { BASE_MAINNET_DIAMOND, BASE_SEPOLIA_DIAMOND } = require("./upgrade-scrum521-oracle-reorg-underflow.js");
const { SAFE, safeInterface, BUY, SELL, pad, toBigInt, snapshotted, decodeRevert } = require("../../test/utils/safeSettlementFixture.js");
const { headerAt, MEMPOOL_API } = require("../lib/bitcoin-headers.js");

const { network } = hre;
const Z = ethers.constants.AddressZero;
const H0 = ethers.constants.HashZero;
const MAX = ethers.constants.MaxUint256;
const BASE_SEPOLIA_CHAIN_ID = 84532;
const HUNDRED_ETH = "0x56BC75E2D63100000";
const INTERVAL = 2016;
const MIN_GAP = 4; // headers: at least one before the cut, one between cut and post-check, two after
const MAX_GAP = 16; // the live oracle keeps the last 17 headers
const FEE_BPS = 40n; // under the Diamond's 100 bps trading-fee cap
const fee40 = (cash) => (cash * FEE_BPS) / 10000n;
const RESOLUTION_FEE_BPS = 200n;
const MASK64 = (1n << 64n) - 1n;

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
const FACTORY_ABI = ["function createProxyWithNonce(address,bytes,uint256) returns (address)", "event ProxyCreation(address indexed proxy, address singleton)"];
const OWNER_SAFE_ABI = [
  "function getOwners() view returns (address[])",
  "function getThreshold() view returns (uint256)",
  "function VERSION() view returns (string)",
  "function nonce() view returns (uint256)",
  "function getTransactionHash(address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,uint256) view returns (bytes32)",
  "function approveHash(bytes32)",
  "function execTransaction(address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,bytes) payable returns (bool)",
];
const EXECUTION_SUCCESS = ethers.utils.id("ExecutionSuccess(bytes32,uint256)");
const POSITION_FEE_ACCRUED = new ethers.utils.Interface(["event PositionFeeAccrued(address indexed collateralToken, uint256 indexed positionId, bytes32 indexed conditionId, uint256 amount)"]);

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
    return text.includes(needle) ? null : `refused for another reason: ${text.slice(0, 240)}`;
  }
}

/** "OK" when `fn` (a transaction or a view) succeeds, otherwise the decoded revert's name. */
async function outcome(fn) {
  try {
    const r = await fn();
    if (r && typeof r.wait === "function") await r.wait();
    return "OK";
  } catch (e) {
    return decodeRevert(e).name;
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

/** Hardhat wants a storage position as a quantity: no leading zeros. */
const quantity = (slot) => "0x" + BigInt(slot).toString(16);
const word = (value) => ethers.utils.hexZeroPad("0x" + BigInt(value).toString(16), 32);
const mappingSlot = (keyType, key, base) => ethers.utils.keccak256(ethers.utils.defaultAbiCoder.encode([keyType, "uint256"], [key, BigInt(base.toString()).toString()]));
const plainHeader = (h) => ({
  prevBlockHash: h.prevBlockHash,
  merkleRootHash: h.merkleRootHash,
  blockHash: h.blockHash,
  blockNumber: ethers.BigNumber.from(h.blockNumber),
  version: h.version,
  timestamp: h.timestamp,
  nBits: h.nBits,
  nonce: h.nonce,
});

// Collection ids are alt_bn128 points (x, with bit 254 as the parity of y), so anyone can compute a
// parent that makes a chosen condition lead to a chosen collection (see test/audit/DOE-06-*.test.js).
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
function parentLeadingTo(target, outcomeCollection) {
  const [x1, y1] = decodePoint(target);
  const [x2, negY2] = decodePoint(outcomeCollection);
  const y2 = FIELD - negY2;
  const m = mod((y2 - y1) * pow(mod(x2 - x1), FIELD - 2n));
  const x = mod(m * m - x1 - x2);
  const y = mod(m * (x1 - x) - y1);
  return ethers.utils.hexZeroPad(ethers.utils.hexlify(x | ((y & 1n) << 254n)), 32);
}

/**
 * Fork Base Sepolia where its oracle is MIN_GAP to MAX_GAP headers behind the live oracle, and return
 * the live headers in between: the rehearsal submits them, as the block-indexer did.
 */
async function forkBaseSepolia() {
  const rpc = process.env.BASE_SEPOLIA_RPC_ENDPOINT;
  if (!rpc) throw new Error("BASE_SEPOLIA_RPC_ENDPOINT is required to fork Base Sepolia");
  const live = new ethers.providers.StaticJsonRpcProvider(rpc);
  const { chainId } = await live.getNetwork();
  if (chainId !== BASE_SEPOLIA_CHAIN_ID) throw new Error(`BASE_SEPOLIA_RPC_ENDPOINT serves chain ${chainId}, expected ${BASE_SEPOLIA_CHAIN_ID}`);
  const oracleLive = new ethers.Contract(BASE_SEPOLIA_DIAMOND, (await hre.artifacts.readArtifact("IDoefinBlockHeaderOracle")).abi, live);
  const liveBlock = await live.getBlockNumber();
  const liveHeight = (await oracleLive.getCurrentBlockHeight({ blockTag: liveBlock })).toNumber();
  const heightAt = async (block) => (await oracleLive.getCurrentBlockHeight({ blockTag: block })).toNumber();

  let blockNumber;
  let forkHeight;
  if (process.env.FORK_BLOCK_NUMBER) {
    blockNumber = Number(process.env.FORK_BLOCK_NUMBER);
    forkHeight = await heightAt(blockNumber);
  } else {
    for (const lookback of [2000, 5000, 10000, 20000, 30000, 45000, 60000, 90000, 120000, 150000, 200000]) {
      blockNumber = liveBlock - lookback;
      forkHeight = await heightAt(blockNumber);
      if (liveHeight - forkHeight >= MIN_GAP) break;
    }
  }
  const gap = liveHeight - forkHeight;
  if (gap < MIN_GAP || gap > MAX_GAP) {
    throw new Error(`At Base Sepolia block ${blockNumber} the oracle is ${gap} headers behind the live one (${forkHeight} vs ${liveHeight}); need ${MIN_GAP}..${MAX_GAP}. Set FORK_BLOCK_NUMBER.`);
  }
  const headers = [];
  for (let h = forkHeight; h <= liveHeight; h++) headers.push(plainHeader(await oracleLive.getBlockHeaderByNumber(h, { blockTag: liveBlock })));

  await network.provider.request({ method: "hardhat_reset", params: [{ forking: { jsonRpcUrl: rpc, blockNumber } }] });
  // Run at the wall clock, as the live chain does: the headers mined since the fork block are not "too new".
  const now = Math.floor(Date.now() / 1000);
  if (now > (await ethers.provider.getBlock("latest")).timestamp) await network.provider.send("evm_setNextBlockTimestamp", [now]);
  await network.provider.send("evm_mine");
  return { blockNumber, liveBlock, liveHeight, forkHeight, forkTip: headers[0], headers: headers.slice(1) };
}

/** Set `holder`'s balance of a standard ERC-20 by finding its balance mapping slot (fork only). */
async function deal(token, holder, amount) {
  const contract = await ethers.getContractAt("MockERC20", token);
  const value = word(amount);
  for (let slot = 0; slot < 60; slot++) {
    for (const [types, values] of [[["address", "uint256"], [holder, slot]], [["uint256", "address"], [slot, holder]]]) {
      const key = ethers.utils.keccak256(ethers.utils.defaultAbiCoder.encode(types, values));
      const original = await ethers.provider.getStorageAt(token, key);
      await network.provider.send("hardhat_setStorageAt", [token, quantity(key), value]);
      if (toBigInt(await contract.balanceOf(holder)) === BigInt(amount)) return;
      await network.provider.send("hardhat_setStorageAt", [token, quantity(key), ethers.utils.hexZeroPad(original, 32)]);
    }
  }
  throw new Error(`Could not find the balance slot of ${token}`);
}

/**
 * The Safe route without the Safe service: the single inner call runs through the real owner Safe's
 * execTransaction, approved by its real owners, who are impersonated on this fork.
 */
function forkSafeClient(gasLog) {
  const safeAt = (address) => new ethers.Contract(address, OWNER_SAFE_ABI, ethers.provider);
  return {
    preflight: async ({ safeAddress }) => {
      const safe = safeAt(safeAddress);
      const [owners, threshold, nonce, version] = await Promise.all([safe.getOwners(), safe.getThreshold(), safe.nonce(), safe.VERSION()]);
      return { owners, threshold: threshold.toNumber(), nonce: nonce.toNumber(), version, pending: 0, isOwner: true };
    },
    proposeAndExecute: async ({ safeAddress, transactions }) => {
      if (transactions.length !== 1) throw new Error("This cut is one inner call");
      const [{ to, data }] = transactions;
      const safe = safeAt(safeAddress);
      const safeTxHash = await safe.getTransactionHash(to, 0, data, 0, 0, 0, 0, Z, Z, await safe.nonce());
      const threshold = (await safe.getThreshold()).toNumber();
      const signers = [...(await safe.getOwners())].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1)).slice(0, threshold);
      for (const owner of signers) await (await safe.connect(await impersonate(owner)).approveHash(safeTxHash)).wait();
      const signatures = ethers.utils.hexConcat(signers.flatMap((owner) => [ethers.utils.hexZeroPad(owner, 32), H0, "0x01"]));
      const [relayer] = await ethers.getSigners();
      const receipt = await (await safe.connect(relayer).execTransaction(to, 0, data, 0, 0, 0, 0, Z, Z, signatures)).wait(); // estimated, as a live sender would
      if (!receipt.logs.some((l) => l.address.toLowerCase() === safeAddress.toLowerCase() && l.topics[0] === EXECUTION_SUCCESS)) throw new Error("No ExecutionSuccess from the owner Safe");
      gasLog.push(receipt.gasUsed.toNumber());
      return { safeTxHash, executionTxHash: receipt.transactionHash, blockNumber: receipt.blockNumber };
    },
  };
}

async function main() {
  if (network.name !== "hardhat") throw new Error(`Run on the in-process hardhat network (the script forks Base Sepolia itself), not "${network.name}"`);
  // hardhat.config.js loads .env, and a ceremony variable left in it must not steer a rehearsal.
  for (const k of ["DRY_RUN", "SKIP_VERIFY", "DIAMOND_ADDRESS", "BLOCK_HEADER_UTILS_ADDRESS", ...FACETS.map((f) => f.env)]) delete process.env[k];
  const deploymentsBefore = listDeployments();

  const fork = await forkBaseSepolia();
  const d = BASE_SEPOLIA_DIAMOND;
  if ((await ethers.provider.getCode(d)) === "0x") throw new Error("No Diamond bytecode — fork failed");
  const at = (n) => ethers.getContractAt(n, d);
  const loupe = await at("IDiamondLoupe");
  const cutter = await at("IDiamondCut");
  const settlementAdmin = await at("SettlementAdminFacet");
  const adminConfig = await at("AdminConfigFacet");
  const settlement = await at("SettlementFacet");
  const verifier = await at("SignatureVerifierFacet");
  const erc1155 = await at("ERC1155Facet");
  const ctf = await at("ConditionalTokensFacet");
  const condMgr = await at("ConditionManagerFacet");
  const marketData = await at("MarketDataFacet");
  const adapter = await at("OracleAdapterFacet");
  const oracle = await at("IDoefinBlockHeaderOracle");
  const ownerAddress = await (await at("OwnershipFacet")).owner();
  const operatorAddress = await settlementAdmin.getOperator();
  const ownerSigner = await impersonate(ownerAddress);
  const operator = await impersonate(operatorAddress);
  const [relayer] = await ethers.getSigners();
  const ownerSafe = new ethers.Contract(ownerAddress, OWNER_SAFE_ABI, ethers.provider);
  const safeSummary = `${(await ownerSafe.getThreshold()).toString()}-of-${(await ownerSafe.getOwners()).length} v${await ownerSafe.VERSION()}, signer(s) ${(await ownerSafe.getOwners()).join(", ")}`;
  const token = COLLATERALS.mUSDT;
  const collateral = await ethers.getContractAt("MockERC20", token);
  const U = toBigInt(await adminConfig.getCollateralUnit(token));
  const [feeReceiver, resolutionFeeBefore] = await adminConfig.getFees();

  console.log("==========================================================");
  console.log("  SCRUM-492 — CertiK fixes cut and rollback, Base Sepolia fork rehearsal");
  console.log("==========================================================");
  console.log(`  Fork block ${fork.blockNumber} (live ${fork.liveBlock})  Diamond ${d}`);
  console.log(`  Oracle     ${fork.forkHeight} on the fork, ${fork.liveHeight} live: ${fork.headers.length} real headers to submit`);
  console.log(`  Owner      ${ownerAddress} (${safeSummary})`);
  console.log(`  Operator   ${operatorAddress}  max fee ${await adminConfig.getMaxFeeRate()} bps  resolution fee ${resolutionFeeBefore} bps  paused ${await settlementAdmin.isTradingPaused()}`);

  const forkTipHash = (await oracle.getLatestBlockHeader()).blockHash;
  check(forkTipHash === fork.forkTip.blockHash, `the fork's oracle tip ${fork.forkHeight} is on the live oracle's chain (…${forkTipHash.slice(-12)})`);
  const submit = (headers) => oracle.connect(relayer).submitBatchBlocks(headers, { gasLimit: 10_000_000 });
  const height = async () => (await oracle.getCurrentBlockHeight()).toNumber();

  // The oracle's timestamp mapping: AppStorage + 197 (oracleAdapterStorage) + 5 (blockHeightToTimestamp).
  const appStorageSource = fs.readFileSync(path.join(hre.config.paths.sources, "libraries", "LibDoefinStorage.sol"), "utf8");
  const APP_STORAGE = BigInt(appStorageSource.match(/STORAGE_POSITION\s*=\s*(0x[0-9a-fA-F]{64})/)[1]);
  const TIMESTAMPS = APP_STORAGE + 197n + 5n;
  const tsSlot = (h) => mappingSlot("uint256", h, TIMESTAMPS);
  const { ADMIN_CONFIG_BASE, QUESTION_STORAGE_BASE, ACCRUED_POSITION_FEES_OFFSET } = _test.slots;
  const recordSlot = (conditionId) => mappingSlot("bytes32", conditionId, QUESTION_STORAGE_BASE.toString());
  const setSlot = (slot, value) => network.provider.send("hardhat_setStorageAt", [d, quantity(slot), word(value)]);
  const forkHeightTimestamp = toBigInt(await adapter.getBlockTimestamp(fork.forkHeight));
  check(
    BigInt(await ethers.provider.getStorageAt(d, tsSlot(fork.forkHeight))) === forkHeightTimestamp && forkHeightTimestamp > 0n,
    `the timestamp mapping sits where the storage layout says (height ${fork.forkHeight} → ${forkHeightTimestamp})`
  );

  // ---------------------------------------------------------------- refusals
  section("Refusals");
  const refusesMainnet = (args) => {
    try {
      refuseMainnet(args);
      return false;
    } catch (e) {
      return e.message.startsWith("Refusing Base mainnet");
    }
  };
  check(refusesMainnet({ name: "base" }), "refuses Base mainnet by network name");
  check(refusesMainnet({ name: "localhost", chainId: 8453 }), "refuses Base mainnet by chain ID");
  check(refusesMainnet({ name: "hardhat", chainId: 31337, diamond: BASE_MAINNET_DIAMOND }), "refuses Base mainnet by Diamond, so a mainnet fork is refused too");
  check(!refusesMainnet({ name: "baseSepolia", chainId: BASE_SEPOLIA_CHAIN_ID, diamond: BASE_SEPOLIA_DIAMOND }), "does not refuse Base Sepolia");
  let err = await refusal(() => runUpgrade({ diamond: BASE_MAINNET_DIAMOND, dryRun: true }), "Refusing Base mainnet");
  check(err === null, `runUpgrade refuses the mainnet Diamond${err ? `: ${err}` : ""}`);
  check(_test.questionNamespaceProblem() === null, "LibQuestionStorage.STORAGE_POSITION is the EIP-7201 slot of doefin.question.storage");

  const blockBeforeDry = await ethers.provider.getBlockNumber();
  const dry = await runUpgrade({ diamond: d, dryRun: true });
  const { plans, build } = dry;
  for (const p of plans) {
    const spec = FACETS.find((f) => f.key === p.key);
    check(
      p.add.map((s) => s.name).sort().join() === [...spec.adds].sort().join() && p.oldFacets.length === 1 && p.stranded.length === 0 && p.replace.length + p.add.length === p.selectors.length,
      `${p.name}: Replace ${p.replace.length}, Add ${p.add.length}${p.add.length ? ` (${p.add.map((s) => s.name).join(", ")})` : ""}, all on ${p.oldFacets[0]}, none stranded`
    );
  }
  const unchangedNames = DIAMOND_FACETS.filter((n) => !FACETS.some((f) => f.name === n));
  check(
    Object.keys(dry.untouched).sort().join() === [...unchangedNames].sort().join(),
    `the ${unchangedNames.length} facets the cut leaves in place carry this build's code: ${unchangedNames.join(", ")}`
  );
  check(dry.library && dry.library.toLowerCase() === SEPOLIA_BLOCK_HEADER_UTILS.toLowerCase(), `the oracle facet will link the deployed BlockHeaderUtils ${SEPOLIA_BLOCK_HEADER_UTILS} (its code is this build's)`);
  check(dry.oracleCheck.problems.length === 0 && dry.oracleCheck.periodStartTime > 0, `the oracle is ready: period start ${dry.oracleCheck.periodStart} recorded (${dry.oracleCheck.periodStartTime}), next boundary ${dry.oracleCheck.nextBoundary}`);
  check((await ethers.provider.getBlockNumber()) === blockBeforeDry && JSON.stringify(listDeployments()) === JSON.stringify(deploymentsBefore), "DRY_RUN sends nothing and writes no record");

  const other = { name: "somethingElse", selector: "0x12345678" };
  const withPlan = (key, change) => plans.map((p) => (p.key === key ? { ...p, ...change(p) } : p));
  const badPlans = {
    "an extra Add": withPlan("oracleAdapter", (p) => ({ add: [...p.add, other] })),
    "an Add missing": withPlan("conditionalTokens", (p) => ({ add: p.add.slice(1) })),
    "a stranded selector": withPlan("settlement", (p) => ({ stranded: [{ facet: p.oldFacets[0], selector: other.selector }] })),
    "a facet on two old facets": withPlan("marketData", (p) => ({ oldFacets: [...p.oldFacets, "0x0000000000000000000000000000000000000001"] })),
    "a selector in two facets": withPlan("signatureVerifier", (p) => ({ selectors: [...p.selectors, plans[0].selectors[0]] })),
    "two facets on one old facet": withPlan("marketData", () => ({ oldFacets: plans.find((p) => p.key === "settlement").oldFacets })),
  };
  check(_test.planProblems(plans).length === 0, "the live plan has no differences from the planned cut");
  for (const [label, bad] of Object.entries(badPlans)) check(_test.planProblems(bad).length > 0, `refuses a plan with ${label}`);

  // The same refusals end to end, each on the live Diamond changed in a snapshot. Nothing may be sent.
  const ownerCutter = cutter.connect(ownerSigner);
  const oracleAdapterOld = plans.find((p) => p.key === "oracleAdapter").oldFacets[0];
  const cutoffSelector = plans.find((p) => p.key === "oracleAdapter").add[0].selector;
  const periodStart = dry.oracleCheck.periodStart;
  const nextBoundary = dry.oracleCheck.nextBoundary;
  const nonceManagerAddress = dry.untouched.NonceManagerFacet;
  const endToEnd = [
    ["the Diamond already routes getTradingCutoffBlock", "must move every selector", () => ownerCutter.diamondCut([{ facetAddress: oracleAdapterOld, action: FacetCutAction.Add, functionSelectors: [cutoffSelector] }], Z, "0x").then((t) => t.wait())],
    [`the first timestamp of the difficulty period (${periodStart}) is missing`, `(${periodStart}) has no recorded timestamp`, () => setSlot(tsSlot(periodStart), 0)],
    [`one of the 11 timestamps behind the tip (${fork.forkHeight - 4}) is missing`, "BlockHeaderOracle_MissingAncestorTimestamp", () => setSlot(tsSlot(fork.forkHeight - 4), 0)],
    ["the appended AdminConfig slot is not empty", "is not empty", () => setSlot(ADMIN_CONFIG_BASE.add(ACCRUED_POSITION_FEES_OFFSET).toString(), 1)],
    ["the question namespace slot is not empty", "is not empty", () => setSlot(QUESTION_STORAGE_BASE.toString(), 1)],
    [`a facet the cut leaves in place (NonceManagerFacet ${nonceManagerAddress}) runs other code`, "do not run this build's code", async () => network.provider.send("hardhat_setCode", [nonceManagerAddress, (await ethers.provider.getCode(nonceManagerAddress)) + "00"])],
  ];
  for (const [label, needle, change] of endToEnd) {
    await snapshotted(async () => {
      await change();
      const block = await ethers.provider.getBlockNumber();
      err = await refusal(() => runUpgrade({ diamond: d }), needle);
      check(err === null && (await ethers.provider.getBlockNumber()) === block, `refuses before sending anything when ${label}${err ? `: ${err}` : ""}`);
    });
  }

  // ---------------------------------------------------------------- the world
  section("World: real Safes, real collateral and real Bitcoin headers on the fork");
  for (const part of ["singleton", "factory", "handler"]) {
    const live = await ethers.provider.getCode(SAFE[part].address);
    check(live.toLowerCase() === SAFE[part].code.toLowerCase(), `Safe 1.4.1 ${part} is live at ${SAFE[part].address}`);
  }
  const { chainId } = await ethers.provider.getNetwork();
  const domain = { name: "Doefin Exchange", version: "3", chainId, verifyingContract: d };
  check(ethers.utils._TypedDataEncoder.hashDomain(domain) === (await verifier.getDomainSeparator()), "EIP-712 domain matches the Diamond's");

  const mm = ethers.Wallet.createRandom().connect(ethers.provider);
  await network.provider.send("hardhat_setBalance", [mm.address, HUNDRED_ETH]);
  await (await (await at("AccessControlFacet")).connect(ownerSigner).addMarketMaker(mm.address)).wait();
  await deal(token, mm.address, 100000n * U);
  await (await collateral.connect(mm).approve(d, MAX)).wait();
  const factory = new ethers.Contract(SAFE.factory.address, FACTORY_ABI, mm);
  const expiry = (await ethers.provider.getBlock("latest")).timestamp + 86400;
  const startMs = BigInt(Date.now());
  let saltCounter = 1n;
  let safeSeq = startMs;
  let questionSeq = 0;
  const limitSalt = () => ((startMs + saltCounter++) << 64n) | saltCounter;
  const newWallet = async () => {
    const w = ethers.Wallet.createRandom().connect(ethers.provider);
    await network.provider.send("hardhat_setBalance", [w.address, HUNDRED_ETH]);
    return w;
  };

  /** Run `data` against `to` as a real Safe transaction signed by the Safe's owner. */
  const exec = async (safe, to, data) => {
    const contract = new ethers.Contract(safe.address, safeInterface, safe.wallet);
    const digest = await contract.getTransactionHash(to, 0, data, 0, 0, 0, 0, Z, Z, await contract.nonce());
    const signature = ethers.utils.joinSignature(safe.wallet._signingKey().signDigest(digest));
    await (await contract.execTransaction(to, 0, data, 0, 0, 0, 0, Z, Z, signature, { gasLimit: 2_000_000 })).wait();
  };
  /** A trader's 1-of-1 Safe 1.4.1, set up the way the frontend does: approvals, then registerOrderSigner. */
  const newSafe = async () => {
    const wallet = await newWallet();
    const initializer = safeInterface.encodeFunctionData("setup", [[wallet.address], 1, Z, "0x", Z, Z, 0, Z]);
    const receipt = await (await factory.createProxyWithNonce(SAFE.singleton.address, initializer, (safeSeq++).toString())).wait();
    const safe = { address: receipt.events.find((e) => e.event === "ProxyCreation").args.proxy, wallet };
    await exec(safe, safe.address, safeInterface.encodeFunctionData("setFallbackHandler", [SAFE.handler.address]));
    await exec(safe, token, collateral.interface.encodeFunctionData("approve", [d, MAX]));
    await exec(safe, d, erc1155.interface.encodeFunctionData("setApprovalForAll", [d, true]));
    await exec(safe, d, verifier.interface.encodeFunctionData("registerOrderSigner", [wallet.address, true]));
    await deal(token, safe.address, 1000n * U);
    return safe;
  };
  const T = await newSafe();
  const M = await newSafe();

  /** Split 1000 units of `conditionId` and give T and M 100 of each outcome. */
  const fundMarket = async (conditionId) => {
    await (await ctf.connect(mm).splitPosition(token, H0, conditionId, [1, 2], (1000n * U).toString())).wait();
    const [market] = await marketData.getMarketsByCondition(conditionId);
    if (!market || market.partitions.map(Number).join() !== "1,2") throw new Error(`The split of ${conditionId} registered no binary market`);
    const [A, B] = market.positionIds;
    for (const safe of [T, M]) for (const pos of [A, B]) await (await erc1155.connect(mm).safeTransferFrom(mm.address, safe.address, pos, (100n * U).toString(), "0x")).wait();
    return { conditionId, A, B };
  };
  const ownerCondition = async (slots = 2) => {
    const questionId = ethers.utils.id(`scrum492-rehearsal-${startMs}-${questionSeq++}`);
    await (await condMgr.connect(ownerSigner).createCondition(ownerAddress, questionId, slots, "ipfs://scrum492-rehearsal")).wait();
    return { questionId, id: ethers.utils.solidityKeccak256(["address", "bytes32", "uint8"], [ownerAddress, questionId, slots]) };
  };
  /** A difficulty-threshold market the way the backend creates one: by a market maker, on the oracle. */
  const difficultyMarket = async (target) => {
    const metadata = ethers.utils.defaultAbiCoder.encode(["uint256", "uint256"], [100_000_000_000_000n, target]);
    const salt = ethers.utils.id(`scrum492-rehearsal-${startMs}-${questionSeq++}`);
    const args = [0, metadata, 2, "ipfs://scrum492-rehearsal", salt];
    const [conditionId] = await condMgr.connect(mm).callStatic.createConditionWithMetadata(...args);
    await (await condMgr.connect(mm).createConditionWithMetadata(...args)).wait();
    return { conditionId, target, settlementBlock: target + 6 };
  };

  const sign = (safe, order) => safe.wallet._signTypedData(domain, ORDER_TYPE, order);
  const ord = (safe, position, side, amount, price, salt = limitSalt()) => ({
    salt: salt.toString(),
    maker: safe.address,
    signer: safe.wallet.address,
    positionId: pad(position),
    collateralToken: token,
    side,
    amount: amount.toString(),
    pricePerToken: price.toString(),
    expiration: expiry,
    nonce: 0,
  });
  /** matchOrders arguments. A leg is { safe, order, fill, takerFee, makerFee }; the fees default to 0. */
  const matchArgs = async (takerSafe, taker, legs) => [
    taker,
    await sign(takerSafe, taker),
    1,
    legs.map((l) => l.order),
    await Promise.all(legs.map((l) => sign(l.safe, l.order))),
    legs.map(() => 1),
    legs.reduce((n, l) => n + BigInt(l.fill), 0n).toString(),
    legs.map((l) => l.fill.toString()),
    legs.map((l) => (l.takerFee ?? 0n).toString()),
    legs.map((l) => (l.makerFee ?? 0n).toString()),
  ];
  const sendMatch = async (args) => outcome(() => settlement.connect(operator).matchOrders(...args, { gasLimit: 6_000_000 }));
  const p3 = (U * 3n) / 10n;
  const p4 = (U * 4n) / 10n;
  const p6 = (U * 6n) / 10n;
  const complementary = (mkt, fee = 0n) => matchArgs(T, ord(T, mkt.A, BUY, U, p4), [{ safe: M, order: ord(M, mkt.A, SELL, U, p4), fill: U, takerFee: fee, makerFee: fee }]);
  const mint = (mkt) => matchArgs(T, ord(T, mkt.A, BUY, U, p4), [{ safe: M, order: ord(M, mkt.B, BUY, U, p6), fill: U }]);
  const merge = (mkt) => matchArgs(T, ord(T, mkt.A, SELL, U, p4), [{ safe: M, order: ord(M, mkt.B, SELL, U, p6), fill: U }]);
  const fillOrderOn = async (mkt) => {
    await deal(token, operatorAddress, 10n * U);
    await (await collateral.connect(operator).approve(d, MAX)).wait();
    const o = ord(M, mkt.A, SELL, U, p4);
    return outcome(async () => settlement.connect(operator).fillOrder(o, await sign(M, o), 1, U.toString(), "0", { gasLimit: 3_000_000 }));
  };
  const positionInfo = async (pos) => {
    const [conditionId, collateralToken, unit, complementId] = await marketData.getPositionInfo(pos);
    return { conditionId, collateralToken, unit: unit.toString(), complementId: complementId.toString() };
  };
  const totals = async () => ({ created: (await adapter.getTotalQuestionsCreated()).toNumber(), resolved: (await adapter.getTotalQuestionsResolved()).toNumber() });
  const queued = async (block, conditionId) => (await adapter.getThresholdQuestionsAtBlock(block)).some((q) => q.conditionId === conditionId);

  const headers = fork.headers;
  const preCount = Math.max(1, Math.floor((headers.length - 2) / 2));
  const [preHeaders, cutHeader, postHeaders, lastHeader] = [headers.slice(0, preCount), headers[preCount], headers.slice(preCount + 1, -1), headers[headers.length - 1]];

  // ---------------------------------------------------------------- before the cut
  section("Before the cut, on the live code");
  await (await submit(preHeaders)).wait();
  check((await height()) === fork.forkHeight + preHeaders.length, `the live oracle accepts ${preHeaders.length} real header(s), to ${fork.forkHeight + preHeaders.length}`);

  const L = await fundMarket((await ownerCondition()).id);
  const preMaker = ord(M, L.A, SELL, U, p3);
  const preTaker = ord(T, L.A, BUY, U, p4);
  const halfFill = U / 2n;
  const preArgs = await matchArgs(T, preTaker, [{ safe: M, order: preMaker, fill: halfFill }]);
  const preHash = await verifier.getOrderHash(preTaker);
  check((await sendMatch(preArgs)) === "OK" && toBigInt(await settlement.getFilledAmount(preHash)) === halfFill, "a limit order on a market created now is half filled");

  const D0 = await difficultyMarket(nextBoundary + 2);
  const D0m = await fundMarket(D0.conditionId);
  check((await sendMatch(await complementary(D0m))) === "OK" && (await queued(D0.settlementBlock, D0.conditionId)), `a difficulty market created before the cut (target ${D0.target}) settles and its question is queued at ${D0.settlementBlock}`);
  check(BigInt(await ethers.provider.getStorageAt(d, recordSlot(D0.conditionId))) === 0n, "the market created before the cut has no question record");

  const C3 = await ownerCondition(3);
  await (await ctf.connect(mm).splitPosition(token, H0, C3.id, [1, 2, 4], (30n * U).toString())).wait();
  const [market3] = await marketData.getMarketsByCondition(C3.id);
  const infoC3Before = await outcome(() => marketData.getPositionInfo(market3.positionIds[0]));
  check(market3.partitions.map(Number).join() === "1,2,4" && infoC3Before !== "OK", `getPositionInfo on a market of three outcomes reverts on the live code (${infoC3Before}) — DOE-15`);

  const prepared = ethers.utils.id(`scrum492-prepared-${startMs}-pre`);
  await (await ctf.connect(ownerSigner).prepareCondition(ownerAddress, prepared, 2)).wait();
  const preparedId = ethers.utils.solidityKeccak256(["address", "bytes32", "uint8"], [ownerAddress, prepared, 2]);
  check((await condMgr.getCondition(preparedId)).creator === Z, "prepareCondition leaves no condition record on the live code — DOE-04");

  const eoaBefore = await newWallet();
  const eoaSigner = ethers.Wallet.createRandom().address;
  const eoaRegistration = await outcome(() => verifier.connect(eoaBefore).registerOrderSigner(eoaSigner, true));
  check(eoaRegistration === "OK" && (await verifier.isRegisteredSigner(eoaBefore.address, eoaSigner)), "an EOA registers an order signer on the live code — DOE-07");

  const infoLBefore = { A: await positionInfo(L.A), B: await positionInfo(L.B) };
  const totalsBefore = await totals();

  // ---------------------------------------------------------------- the cut
  section("The cut, through the real owner Safe");
  const recordDir = fs.mkdtempSync(path.join(os.tmpdir(), "scrum492-rehearsal-"));
  const routingBefore = await readRouting(loupe);
  const facetCountBefore = (await loupe.facets()).length;
  const cutGas = [];
  const upgrade = await runUpgrade({
    diamond: d,
    recordDir,
    safeClient: forkSafeClient(cutGas),
    afterCut: async () => {
      await (await submit([cutHeader])).wait();
      console.log(`  (rehearsal: header ${cutHeader.blockNumber} lands between the cut and the post-check, as the block-indexer's would)`);
    },
  });
  const rec = JSON.parse(fs.readFileSync(upgrade.recordFile, "utf8"));
  check(rec.postCheck.ok === true && rec.postCheck.notes.some((n) => n.startsWith("oracle advanced")), `record written, post-check passed and noted the header (${rec.postCheck.notes.join("; ")})`);
  check(rec.cutRoute === "safe" && Boolean(rec.safeTxHash), `the cut executed through Safe ${ownerAddress} (${safeSummary}), gas ${cutGas[0]}`);
  const recordAdds = rec.cut.filter((c) => c.action === "Add").flatMap((c) => c.functionSelectors);
  const addSelectors = plans.flatMap((p) => p.add.map((s) => s.selector));
  check(
    rec.cut.filter((c) => c.action === "Replace").length === FACETS.length && rec.cut.every((c) => c.action !== "Remove") && recordAdds.sort().join() === [...addSelectors].sort().join(),
    `the record's cut is ${FACETS.length} Replace entries and Add ${recordAdds.length} (${ADDED.join(", ")})`
  );
  const zeroPrevious = Object.entries(rec.previousRouting).filter(([, f]) => f === Z).map(([s]) => s);
  check(
    zeroPrevious.sort().join() === [...addSelectors].sort().join() && Object.keys(rec.previousRouting).length === plans.reduce((n, p) => n + p.selectors.length, 0),
    `previousRouting has all ${Object.keys(rec.previousRouting).length} selectors of the cut, 0x0 for exactly the 4 added`
  );
  check(rec.blockHeaderUtils.address.toLowerCase() === SEPOLIA_BLOCK_HEADER_UTILS.toLowerCase() && rec.blockHeaderUtils.deployedByThisCut === false, "the record names the reused library, not deployed by this cut");
  check(Object.keys(rec.unchangedFacets).length === unchangedNames.length && rec.gitCommit && rec.cutBlock, `the record lists the ${unchangedNames.length} unchanged facets, commit ${String(rec.gitCommit).slice(0, 7)} and cut block ${rec.cutBlock}`);
  let runtimeMatches = true;
  for (const spec of FACETS) runtimeMatches = runtimeMatches && ethers.utils.keccak256(await ethers.provider.getCode(rec.facets[spec.key])) === rec.runtime[spec.key].keccak;
  check(runtimeMatches, "every new facet on the fork has the runtime keccak the record states");
  const keptSha = crypto.createHash("sha256").update(zlib.gunzipSync(fs.readFileSync(upgrade.keptBuildInfo))).digest("hex");
  check(keptSha === rec.build.sha256, `the build-info kept beside the record is the build's (${(fs.statSync(upgrade.keptBuildInfo).size / 1e6).toFixed(1)} MB gzipped)`);
  err = await refusal(() => runUpgrade({ diamond: d, dryRun: true }), "looks applied already");
  check(err === null, `a second run refuses: the cut is already applied${err ? `: ${err}` : ""}`);

  // ---------------------------------------------------------------- after the cut
  section("After the cut: routing and the oracle (DOE-05, DOE-02)");
  const routingAfterCut = await readRouting(loupe);
  const wanted = Object.fromEntries(plans.flatMap((p) => p.selectors.map((s) => [s.selector, rec.facets[p.key].toLowerCase()])));
  const moved = routingDiff(routingBefore, routingAfterCut);
  check(moved.join() === Object.keys(wanted).sort().join() && moved.every((sel) => routingAfterCut[sel] === wanted[sel]), `exactly the ${moved.length} selectors of the cut moved, each to its new facet`);
  check((await loupe.facets()).length === facetCountBefore && plans.every((p) => !Object.values(routingAfterCut).includes(p.oldFacets[0])), `the ${FACETS.length} old facets are gone from the loupe, facet count unchanged (${facetCountBefore})`);

  if (postHeaders.length) await (await submit(postHeaders)).wait();
  const tip = await height();
  const missing = tip - 3;
  const doe05 = await snapshotted(async () => {
    await setSlot(tsSlot(missing), 0);
    return { median: await outcome(() => oracle.medianBlockTime()), next: await outcome(() => submit([lastHeader])) };
  });
  check(doe05.median === "BlockHeaderOracle_MissingAncestorTimestamp" && doe05.next === "BlockHeaderOracle_MissingAncestorTimestamp", `with the timestamp of ${missing} missing, medianBlockTime and the next header revert ${doe05.next} — DOE-05`);
  await (await submit([lastHeader])).wait();
  const liveTip = headers[headers.length - 1];
  check((await height()) === fork.liveHeight && (await oracle.getLatestBlockHeader()).blockHash === liveTip.blockHash, `the new oracle accepts the real headers to the live tip ${fork.liveHeight} (…${liveTip.blockHash.slice(-12)})`);
  const median = toBigInt(await oracle.medianBlockTime());
  check(median > 0n, `medianBlockTime reads 11 recorded timestamps: ${median}`);

  const headerFor = (blockNumber) => ({ ...plainHeader(liveTip), blockNumber: ethers.BigNumber.from(blockNumber) });
  const record = (signer, header) => outcome(() => oracle.connect(signer).recordPeriodStart(header));
  check((await record(mm, headerFor(periodStart))) === "NotContractOwner", "recordPeriodStart is owner only");
  check((await record(ownerSigner, headerFor(periodStart))) === "BlockHeaderOracle_PeriodStartAlreadyRecorded", `the recorded period start ${periodStart} cannot be replaced`);
  check((await record(ownerSigner, headerFor(periodStart + 1))) === "BlockHeaderOracle_InvalidPeriodStart", "a height that is not a period start is refused");
  check((await record(ownerSigner, headerFor(nextBoundary))) === "BlockHeaderOracle_InvalidPeriodStart", "a period start above the oracle's tip is refused");
  const realStart = await headerAt(periodStart);
  check(BigInt(realStart.timestamp) === BigInt(dry.oracleCheck.periodStartTime), `the real header of ${periodStart} (${MEMPOOL_API}) has the timestamp the live oracle recorded: ${realStart.timestamp}`);
  await snapshotted(async () => {
    await setSlot(tsSlot(periodStart), 0);
    const flagged = await _test.oracleProblems(d);
    check(flagged.problems.some((p) => p.includes(`(${periodStart}) has no recorded timestamp`)), `with the period start cleared, the pre-flight names it: the oracle would stop at ${nextBoundary}`);
    check((await record(ownerSigner, { ...realStart, nonce: (realStart.nonce ^ 1) >>> 0 })) === "BlockHeaderOracle_InvalidBlockHash", "a period-start header without valid proof of work is refused");
    check((await record(ownerSigner, { ...realStart, nBits: realStart.nBits + 1 })) === "BlockHeaderOracle_UnexpectedDifficulty", "a period-start header with another difficulty is refused");
    check((await record(ownerSigner, realStart)) === "OK" && toBigInt(await adapter.getBlockTimestamp(periodStart)) === BigInt(realStart.timestamp), `the owner records the real header: the timestamp of ${periodStart} is back — DOE-02`);
    check((await _test.oracleProblems(d)).problems.length === 0, "and the pre-flight is clean again");
  });

  section("After the cut: settlement (regression) and the trading cutoff (DOE-13)");
  check((await sendMatch(preArgs)) === "OK" && toBigInt(await settlement.getFilledAmount(preHash)) === U, "the limit order half filled before the cut settles its other half");
  const accruedBefore = toBigInt(await adminConfig.getAccruedFees(token));
  const fee = fee40(p4);
  check((await sendMatch(await complementary(L, fee))) === "OK" && toBigInt(await adminConfig.getAccruedFees(token)) === accruedBefore + 2n * fee, `Complementary settles and accrues its fees (${2n * fee})`);
  check((await sendMatch(await mint(L))) === "OK", "Mint settles");
  check((await sendMatch(await merge(L))) === "OK", "Merge settles");

  const D1 = await difficultyMarket(nextBoundary + 1);
  const D1m = await fundMarket(D1.conditionId);
  const cutoff = nextBoundary - 1;
  const raw = BigInt(await ethers.provider.getStorageAt(d, recordSlot(D1.conditionId)));
  check(
    toBigInt(await adapter.getTradingCutoffBlock(D1.conditionId)) === BigInt(cutoff) && (raw & MASK64) === BigInt(cutoff) && ((raw >> 64n) & MASK64) === BigInt(D1.settlementBlock) && ((raw >> 128n) & 0xffn) === 0n,
    `a difficulty market created after the cut (target ${D1.target}) records cutoff ${cutoff} and settlement block ${D1.settlementBlock}`
  );
  check(toBigInt(await adapter.getTradingCutoffBlock(D0.conditionId)) === 0n && toBigInt(await adapter.getTradingCutoffBlock(L.conditionId)) === 0n, "the market created before the cut, and an owner market, have no cutoff");
  check((await sendMatch(await complementary(D1m))) === "OK", "the new market settles while the oracle is below its cutoff");
  await snapshotted(async () => {
    const now = await height();
    await setSlot(recordSlot(D1.conditionId), (raw & ~MASK64) | BigInt(now));
    const viaMatch = await sendMatch(await complementary(D1m));
    const viaFill = await fillOrderOn(D1m);
    check(viaMatch === "TradingCutoffReached" && viaFill === "TradingCutoffReached", `with its cutoff at the oracle's height ${now}, matchOrders and fillOrder revert ${viaMatch} — DOE-13`);
  });
  check((await sendMatch(await complementary(D0m))) === "OK", "the market created before the cut still settles (no record, no cutoff)");

  section("After the cut: voiding (DOE-09), nested fees (DOE-06), signers (DOE-07), records (DOE-04), positions (DOE-15)");
  await snapshotted(async () => {
    const before = await totals();
    const inQueue = await queued(D1.settlementBlock, D1.conditionId);
    await (await condMgr.connect(mm).cancelCondition(D1.conditionId)).wait();
    await (await condMgr.connect(ownerSigner).voidCondition(D1.conditionId)).wait();
    const after = await totals();
    check(inQueue && !(await queued(D1.settlementBlock, D1.conditionId)) && after.resolved === before.resolved + 1, `voiding the new market takes its question out of the queue at ${D1.settlementBlock} and counts it resolved — DOE-09`);
  });
  await snapshotted(async () => {
    const before = await totals();
    await (await condMgr.connect(mm).cancelCondition(D0.conditionId)).wait();
    await (await condMgr.connect(ownerSigner).voidCondition(D0.conditionId)).wait();
    check((await queued(D0.settlementBlock, D0.conditionId)) && (await totals()).resolved === before.resolved, "voiding the market created before the cut leaves its question queued, to be skipped at settlement as before");
  });

  await snapshotted(async () => {
    const AMOUNT = 1000n * U;
    const FEE = (AMOUNT * RESOLUTION_FEE_BPS) / 10000n;
    await (await adminConfig.connect(ownerSigner).setResolutionFeeBps(Number(RESOLUTION_FEE_BPS))).wait();
    const won = await ownerCondition();
    const open = await ownerCondition();
    await (await ctf.connect(mm).splitPosition(token, H0, won.id, [1, 2], AMOUNT.toString())).wait();
    const winner = await ctf.getCollectionId(H0, won.id, 1);
    await (await ctf.connect(ownerSigner).reportPayouts(won.questionId, [1, 0])).wait();
    await (await ctf.connect(mm).splitPosition(token, winner, open.id, [1, 2], AMOUNT.toString())).wait();
    const x = await ctf.getCollectionId(H0, open.id, 1);
    const xPos = await ctf.getPositionId(token, x);
    const receipt = await (await ctf.connect(mm).redeemPositions(token, x, won.id, [1])).wait();
    const booked = receipt.logs.filter((l) => l.address.toLowerCase() === d.toLowerCase() && l.topics[0] === POSITION_FEE_ACCRUED.getEventTopic("PositionFeeAccrued")).map((l) => POSITION_FEE_ACCRUED.parseLog(l))[0];
    check(
      booked && toBigInt(booked.args.amount) === FEE && toBigInt(await ctf.getAccruedPositionFees(xPos)) === FEE && toBigInt(await erc1155.balanceOf(mm.address, xPos)) === AMOUNT - FEE,
      `a nested redeem of a resolved condition pays ${RESOLUTION_FEE_BPS} bps, booked in the parent position (${FEE}) — DOE-06`
    );
    const attacker = await newWallet();
    const fakeParent = parentLeadingTo(x, await ctf.getCollectionId(H0, won.id, 2));
    const viaFake = await outcome(() => ctf.connect(attacker).collectPositionFees(token, fakeParent, won.id, 2));
    check((await ctf.getCollectionId(fakeParent, won.id, 2)) === x && viaFake === "NotContractOwner" && toBigInt(await ctf.getAccruedPositionFees(xPos)) === FEE, "a made-up parent leading to the same position cannot erase the claim: nested collection is owner only");
    const bank = toBigInt(await adminConfig.getAccruedFees(token));
    await (await ctf.connect(ownerSigner).reportPayouts(open.questionId, [1, 0])).wait();
    await (await ctf.connect(attacker).collectPositionFees(token, H0, open.id, 1)).wait();
    check(toBigInt(await adminConfig.getAccruedFees(token)) === bank + FEE && toBigInt(await ctf.getAccruedPositionFees(xPos)) === 0n, "after the parent resolves, anyone turns the root claim into accrued fees");
    const receiverBefore = toBigInt(await collateral.balanceOf(feeReceiver));
    await (await adminConfig.connect(ownerSigner).withdrawFees(token, FEE.toString())).wait();
    check(toBigInt(await collateral.balanceOf(feeReceiver)) === receiverBefore + FEE, `and withdrawFees pays it to the fee receiver ${feeReceiver}`);
  });

  const eoaAfter = await newWallet();
  check((await outcome(() => verifier.connect(eoaAfter).registerOrderSigner(eoaSigner, true))) === "SignerRegistrationRequiresContract", "an EOA can no longer register an order signer — DOE-07");
  check(!(await verifier.isRegisteredSigner(eoaBefore.address, eoaSigner)), "the EOA registration made before the cut no longer counts");
  check((await outcome(() => verifier.connect(eoaBefore).registerOrderSigner(eoaSigner, false))) === "OK", "an EOA can still remove a registration");
  const safeAfter = await newSafe();
  check(await verifier.isRegisteredSigner(safeAfter.address, safeAfter.wallet.address), "a trader Safe created after the cut registers its signer as before");

  const preparedAfter = ethers.utils.id(`scrum492-prepared-${startMs}-post`);
  await (await ctf.connect(ownerSigner).prepareCondition(ownerAddress, preparedAfter, 2)).wait();
  const condAfter = await condMgr.getCondition(ethers.utils.solidityKeccak256(["address", "bytes32", "uint8"], [ownerAddress, preparedAfter, 2]));
  check(condAfter.creator === ownerAddress && condAfter.active === true, "prepareCondition writes the condition record, creator the owner — DOE-04");

  const info3 = await positionInfo(market3.positionIds[0]);
  check(info3.conditionId === C3.id && info3.complementId === "0", "getPositionInfo answers on a market of three outcomes, complement 0 — DOE-15");
  const infoLAfter = { A: await positionInfo(L.A), B: await positionInfo(L.B) };
  check(JSON.stringify(infoLAfter) === JSON.stringify(infoLBefore) && infoLAfter.A.complementId === L.B.toString(), "getPositionInfo on a binary market is unchanged");
  const totalsAfter = await totals();
  check(totalsAfter.created >= totalsBefore.created + 1 && totalsAfter.resolved >= totalsBefore.resolved, `question totals carried over: created ${totalsBefore.created} → ${totalsAfter.created}, resolved ${totalsBefore.resolved} → ${totalsAfter.resolved}`);

  // ---------------------------------------------------------------- rollback
  section("Rollback, from the record's previousRouting");
  await snapshotted(async () => {
    const byFacet = {};
    for (const [selector, facet] of Object.entries(rec.previousRouting)) (byFacet[facet] ||= []).push(selector);
    const reverse = Object.entries(byFacet).map(([facet, selectors]) => ({ facetAddress: facet, action: facet === Z ? FacetCutAction.Remove : FacetCutAction.Replace, functionSelectors: selectors }));
    await (await ownerCutter.diamondCut(reverse, Z, "0x")).wait();
    const routing = await readRouting(loupe);
    check(routingDiff(routingBefore, routing).length === 0, `the reverse cut (${reverse.length} entries) restores the routing exactly: all ${Object.keys(routing).length} selectors as before the cut`);
    check((await loupe.facetAddress(cutoffSelector)) === Z && (await loupe.facets()).length === facetCountBefore, "getTradingCutoffBlock is no longer routed, facet count unchanged");
    check((await sendMatch(await complementary(L))) === "OK" && (await sendMatch(await complementary(D1m))) === "OK", "settlement works on the previous facets, the market created after the cut included");
  });
  check(routingDiff(routingAfterCut, await readRouting(loupe)).length === 0, "outside the snapshot the cut is still in place");

  check(JSON.stringify(listDeployments()) === JSON.stringify(deploymentsBefore), "nothing was written under deployments/");
  fs.rmSync(recordDir, { recursive: true, force: true });

  console.log("\n==========================================================");
  console.log(`  Fork block: ${fork.blockNumber}, oracle ${fork.forkHeight} → ${fork.liveHeight} with real headers`);
  console.log(`  Build:      ${build.id} (${build.sources} sources, solc ${build.solc})`);
  for (const spec of FACETS) console.log(`  ${spec.name.padEnd(26)} ${rec.runtime[spec.key].bytes} bytes, runtime keccak ${rec.runtime[spec.key].keccak}`);
  console.log(`  Library:    ${rec.blockHeaderUtils.address} (reused)`);
  console.log(`  Owner:      ${ownerAddress} (${safeSummary}), cut gas ${cutGas[0]}`);
  console.log(`  REHEARSAL:  ${passed} PASS, ${failed.length} FAIL`);
  if (failed.length) {
    failed.forEach((f) => console.log(`     - ${f}`));
    console.log("==========================================================\n");
    process.exit(1);
  }
  console.log("==========================================================\n");
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(`\n❌ rehearsal errored after ${passed} PASS, ${failed.length} FAIL:`, e);
    process.exit(1);
  });
