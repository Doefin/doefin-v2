/* global ethers */
/**
 * SCRUM-492 — the CertiK round-2 cut and its rollback, rehearsed on a local fork of Base Sepolia.
 *
 * Applies upgrade-scrum492-certik-round2.js to the live state, through the real owner Safe's
 * execTransaction and MultiSend 1.4.1 with its owners impersonated, then exercises every fix
 * on that state. Checks, in order:
 *   - the refusals: Base mainnet; a cut plan other than the three facets replaced and the two receiver
 *     selectors removed; a Diamond that no longer routes them; a facet the cut leaves in place that
 *     does not carry this build's code; a MiningDuration question still queued. Each refuses before
 *     anything is sent;
 *   - before the cut, on the live code, one check per finding: a MiningDuration market is created
 *     (DOE-23); a market is created with the oracle 61 minutes behind (DOE-27); a resolved condition is
 *     cancelled (DOE-18); a fillOrder buyer's fee comes out of the operator's proceeds (DOE-16); a
 *     resolver reports payouts from its settlement callback (DOE-26); an outside ERC-1155 token is
 *     accepted and the receiver interface is claimed (DOE-25); IMarketData is not claimed (DOE-17);
 *   - the cut: one Safe transaction carrying the cut and setMaxOracleStaleness(3600), the record, the
 *     kept build-info, the twelve facets left in place, a second run refusing;
 *   - after the cut, the same checks with the fixed outcome, the 36-block margin at the real oracle
 *     tip, and settlement on all three paths;
 *   - a MultiSend whose second call fails applies neither call;
 *   - the rollback built from the record restores the routing and the staleness limit exactly.
 *
 * Run:  npm run upgrade:scrum492-r2:rehearse:sepolia
 * Needs BASE_SEPOLIA_RPC_ENDPOINT (an archive endpoint). Forks the block before the live cut
 * (PRE_CUT_BLOCK) unless FORK_BLOCK_NUMBER says otherwise: after the cut the upgrade refuses, as it
 * should. The fork runs at its own block time, so the oracle's tip is as old as it was then.
 * The pre-flight's MiningDuration scan reads the live chain at the fork block, the same state, so the
 * fork does not fetch ~4000 storage slots. Never sends anything to a live network and writes nothing
 * under deployments/: the record goes to a temp dir, is read back, then removed.
 */

const hre = require("hardhat");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");
const { runUpgrade, FACETS, REMOVED, DIAMOND_FACETS, TARGET_MAX_ORACLE_STALENESS, RECEIVER_INTERFACE_ID, FacetCutAction, refuseMainnet, interfaceId, _test } = require("./upgrade-scrum492-certik-round2.js");
const { COLLATERALS, impersonate, readRouting, routingDiff } = require("./upgrade-scrum559-market-orders.js");
const { BASE_MAINNET_DIAMOND, BASE_SEPOLIA_DIAMOND } = require("./upgrade-scrum521-oracle-reorg-underflow.js");
const { BUY, SELL, pad, toBigInt, snapshotted, decodeRevert } = require("../../test/utils/safeSettlementFixture.js");

const { network } = hre;
const Z = ethers.constants.AddressZero;
const H0 = ethers.constants.HashZero;
const MAX = ethers.constants.MaxUint256;
const BASE_SEPOLIA_CHAIN_ID = 84532;
const HUNDRED_ETH = "0x56BC75E2D63100000";
const PERIOD = 2016;
const MARGIN = 36; // LibConditionMetadata.CREATION_LAG_MARGIN_BLOCKS
const FEE_BPS = 40n; // under the Diamond's 100 bps trading-fee cap
/** Safe 1.4.1 MultiSend: protocol-kit's createTransaction batches through it (onlyCalls is false in safe-multisend.js). */
const MULTI_SEND = "0x38869bf66a61cF6bDB996A6aE40D5853Fd43B526";
const MULTI_SEND_ABI = new ethers.utils.Interface(["function multiSend(bytes transactions)"]);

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

const quantity = (slot) => "0x" + BigInt(slot).toString(16);
const word = (value) => ethers.utils.hexZeroPad("0x" + BigInt(value).toString(16), 32);

// The round-2 cut is live on Base Sepolia since block 75627821
// (deployments/baseSepolia/scrum492-certik-round2-2026-12-23T17-37-13-889Z.json).
const PRE_CUT_BLOCK = 75627820;

/** Fork Base Sepolia at FORK_BLOCK_NUMBER, else at PRE_CUT_BLOCK, running at the fork block's own time. */
async function forkBaseSepolia() {
  const rpc = process.env.BASE_SEPOLIA_RPC_ENDPOINT;
  if (!rpc) throw new Error("BASE_SEPOLIA_RPC_ENDPOINT is required to fork Base Sepolia");
  const live = new ethers.providers.StaticJsonRpcProvider(rpc);
  const { chainId } = await live.getNetwork();
  if (chainId !== BASE_SEPOLIA_CHAIN_ID) throw new Error(`BASE_SEPOLIA_RPC_ENDPOINT serves chain ${chainId}, expected ${BASE_SEPOLIA_CHAIN_ID}`);
  const blockNumber = process.env.FORK_BLOCK_NUMBER ? Number(process.env.FORK_BLOCK_NUMBER) : PRE_CUT_BLOCK;
  await network.provider.request({ method: "hardhat_reset", params: [{ forking: { jsonRpcUrl: rpc, blockNumber } }] });
  // Not the wall clock: on a fork days old the oracle's tip would look days stale, and the
  // staleness-gated creations before the cut (DOE-23, DOE-27) would fail for that reason alone.
  await network.provider.send("evm_setNextBlockTimestamp", [(await ethers.provider.getBlock("latest")).timestamp + 1]);
  await network.provider.send("evm_mine");
  return { blockNumber, live };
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

/** MultiSend's packed encoding: operation, to, value, data length, data, per call. */
function encodeMultiSend(transactions) {
  const packed = ethers.utils.hexConcat(
    transactions.map((t) => ethers.utils.solidityPack(["uint8", "address", "uint256", "uint256", "bytes"], [0, t.to, 0, ethers.utils.hexDataLength(t.data), t.data]))
  );
  return MULTI_SEND_ABI.encodeFunctionData("multiSend", [packed]);
}

/**
 * The Safe route without the Safe service: one call runs through the real owner Safe's execTransaction,
 * several through MultiSend 1.4.1 by delegatecall, as the Safe SDK batches them. Approved by
 * the Safe's real owners, impersonated on this fork.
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
      const [to, data, operation] = transactions.length === 1 ? [transactions[0].to, transactions[0].data, 0] : [MULTI_SEND, encodeMultiSend(transactions), 1];
      const safe = safeAt(safeAddress);
      const safeTxHash = await safe.getTransactionHash(to, 0, data, operation, 0, 0, 0, Z, Z, await safe.nonce());
      const threshold = (await safe.getThreshold()).toNumber();
      const signers = [...(await safe.getOwners())].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1)).slice(0, threshold);
      for (const owner of signers) await (await safe.connect(await impersonate(owner)).approveHash(safeTxHash)).wait();
      const signatures = ethers.utils.hexConcat(signers.flatMap((owner) => [ethers.utils.hexZeroPad(owner, 32), H0, "0x01"]));
      const [relayer] = await ethers.getSigners();
      const receipt = await (await safe.connect(relayer).execTransaction(to, 0, data, operation, 0, 0, 0, Z, Z, signatures, { gasLimit: 8_000_000 })).wait();
      if (!receipt.logs.some((l) => l.address.toLowerCase() === safeAddress.toLowerCase() && l.topics[0] === EXECUTION_SUCCESS)) throw new Error("No ExecutionSuccess from the owner Safe");
      gasLog.push(receipt.gasUsed.toNumber());
      return { safeTxHash, executionTxHash: receipt.transactionHash, blockNumber: receipt.blockNumber };
    },
  };
}

async function main() {
  if (network.name !== "hardhat") throw new Error(`Run on the in-process hardhat network (the script forks Base Sepolia itself), not "${network.name}"`);
  // hardhat.config.js loads .env, and a ceremony variable left in it must not steer a rehearsal.
  for (const k of ["DRY_RUN", "SKIP_VERIFY", "DIAMOND_ADDRESS", "ALLOW_PENDING_MINING_DURATION", "NEW_CERTIK_ROUND2_INIT_ADDRESS", ...FACETS.map((f) => f.env)]) delete process.env[k];
  const deploymentsBefore = listDeployments();

  const fork = await forkBaseSepolia();
  const liveScan = { provider: fork.live, blockTag: fork.blockNumber };
  const d = BASE_SEPOLIA_DIAMOND;
  if ((await ethers.provider.getCode(d)) === "0x") throw new Error("No Diamond bytecode — fork failed");
  const at = (n) => ethers.getContractAt(n, d);
  const loupe = await at("DiamondLoupeFacet");
  const cutter = await at("IDiamondCut");
  const settlementAdmin = await at("SettlementAdminFacet");
  const adminConfig = await at("AdminConfigFacet");
  const settlement = await at("SettlementFacet");
  const erc1155 = await at("ERC1155Facet");
  const ctf = await at("ConditionalTokensFacet");
  const condMgr = await at("ConditionManagerFacet");
  const marketData = await at("MarketDataFacet");
  const oracle = await at("IDoefinBlockHeaderOracle");
  const ownerAddress = await (await at("OwnershipFacet")).owner();
  const operatorAddress = await settlementAdmin.getOperator();
  const ownerSigner = await impersonate(ownerAddress);
  const operator = await impersonate(operatorAddress);
  const ownerSafe = new ethers.Contract(ownerAddress, OWNER_SAFE_ABI, ethers.provider);
  const safeSummary = `${(await ownerSafe.getThreshold()).toString()}-of-${(await ownerSafe.getOwners()).length} v${await ownerSafe.VERSION()}, signer(s) ${(await ownerSafe.getOwners()).join(", ")}`;
  const token = COLLATERALS.mUSDT;
  const collateral = await ethers.getContractAt("MockERC20", token);
  const U = toBigInt(await adminConfig.getCollateralUnit(token));
  const stalenessBefore = await adminConfig.getMaxOracleStaleness();
  const marketDataId = await interfaceId("IMarketData");
  const tip = await oracle.getLatestBlockHeader();
  const tipHeight = tip.blockNumber.toNumber();
  const tipTime = Number(tip.timestamp);

  console.log("==========================================================");
  console.log("  SCRUM-492 — CertiK round-2 cut and rollback, Base Sepolia fork rehearsal");
  console.log("==========================================================");
  console.log(`  Fork block ${fork.blockNumber}  Diamond ${d}`);
  console.log(`  Oracle     tip ${tipHeight}, ${Math.floor(Date.now() / 1000) - tipTime} s old  staleness limit ${stalenessBefore} s`);
  console.log(`  Owner      ${ownerAddress} (${safeSummary})`);
  console.log(`  Operator   ${operatorAddress}  max fee ${await adminConfig.getMaxFeeRate()} bps  paused ${await settlementAdmin.isTradingPaused()}`);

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

  const blockBeforeDry = await ethers.provider.getBlockNumber();
  const dry = await runUpgrade({ diamond: d, dryRun: true, scan: liveScan });
  const { plans, removal, build } = dry;
  for (const p of plans) {
    check(p.add.length === 0 && p.oldFacets.length === 1 && p.stranded.length === 0 && p.replace.length === p.selectors.length, `${p.name}: Replace ${p.replace.length}, Add 0, all on ${p.oldFacets[0]}, none stranded`);
  }
  const receiverFacet = removal.facets[0];
  check(removal.facets.length === 1 && removal.others.length === 0, `the two receiver selectors sit on one facet, ${receiverFacet}, which serves nothing else`);
  const unchangedNames = DIAMOND_FACETS.filter((n) => !FACETS.some((f) => f.name === n));
  check(Object.keys(dry.untouched).sort().join() === [...unchangedNames].sort().join(), `the ${unchangedNames.length} facets the cut leaves in place carry this build's code: ${unchangedNames.join(", ")}`);
  check(dry.setStaleness === (stalenessBefore !== TARGET_MAX_ORACLE_STALENESS), `the staleness limit ${stalenessBefore} s is planned to become ${TARGET_MAX_ORACLE_STALENESS} s`);
  check(dry.scan.found.length === 0 && dry.scan.to - dry.scan.from + 1 === 2 * PERIOD + 6, `no MiningDuration question is queued at heights ${dry.scan.from}..${dry.scan.to}`);
  check(dry.stateBefore.interfaces[`IERC1155TokenReceiver ${RECEIVER_INTERFACE_ID}`] === true && dry.stateBefore.interfaces[`IMarketData ${marketDataId}`] === false, `the live Diamond claims the receiver interface and not IMarketData ${marketDataId}`);
  check((await ethers.provider.getBlockNumber()) === blockBeforeDry && JSON.stringify(listDeployments()) === JSON.stringify(deploymentsBefore), "DRY_RUN sends nothing and writes no record");

  const other = { name: "somethingElse", selector: "0x12345678" };
  const withPlan = (key, change) => plans.map((p) => (p.key === key ? { ...p, ...change(p) } : p));
  const badPlans = {
    "an Add": [withPlan("settlement", (p) => ({ add: [other] })), removal],
    "a stranded selector": [withPlan("conditionalTokens", (p) => ({ stranded: [{ facet: p.oldFacets[0], selector: other.selector }] })), removal],
    "a facet on two old facets": [withPlan("conditionManager", (p) => ({ oldFacets: [...p.oldFacets, "0x0000000000000000000000000000000000000001"] })), removal],
    "the receiver selectors on two facets": [plans, { ...removal, facets: [...removal.facets, "0x0000000000000000000000000000000000000001"] }],
    "the receiver facet serving another selector": [plans, { ...removal, others: [{ facet: receiverFacet, selector: other.selector }] }],
    "a receiver selector not routed": [plans, { ...removal, previous: { ...removal.previous, [REMOVED[1].selector]: Z } }],
    "the receiver selectors on a replaced facet": [plans, { ...removal, facets: plans[0].oldFacets }],
  };
  check(_test.planProblems(plans, removal).length === 0, "the live plan has no differences from the planned cut");
  for (const [label, [p, r]] of Object.entries(badPlans)) check(_test.planProblems(p, r).length > 0, `refuses a plan with ${label}`);

  // The same refusals end to end, each on the live Diamond changed in a snapshot. Nothing may be sent.
  const ownerCutter = cutter.connect(ownerSigner);
  const nonceManagerAddress = dry.untouched.NonceManagerFacet;
  const mm = ethers.Wallet.createRandom().connect(ethers.provider);
  await network.provider.send("hardhat_setBalance", [mm.address, HUNDRED_ETH]);
  await (await (await at("AccessControlFacet")).connect(ownerSigner).addMarketMaker(mm.address)).wait();
  await deal(token, mm.address, 1_000_000n * U);
  await (await collateral.connect(mm).approve(d, MAX)).wait();
  let seq = 0;
  const startMs = Date.now();
  const tag = () => `scrum492-r2-rehearsal-${startMs}-${seq++}`;
  const durationArgs = () => [3, ethers.utils.defaultAbiCoder.encode(["uint256", "uint256", "uint256[]"], [tipHeight + 1, 12, [5400, 9000]]), 3, "ipfs://scrum492-r2", ethers.utils.id(tag())];
  const endToEnd = [
    ["the receiver selectors are no longer routed", "looks applied already", () => ownerCutter.diamondCut([{ facetAddress: Z, action: FacetCutAction.Remove, functionSelectors: REMOVED.map((s) => s.selector) }], Z, "0x").then((t) => t.wait())],
    [`a facet the cut leaves in place (NonceManagerFacet ${nonceManagerAddress}) runs other code`, "do not run this build's code", async () => network.provider.send("hardhat_setCode", [nonceManagerAddress, (await ethers.provider.getCode(nonceManagerAddress)) + "00"])],
    ["a MiningDuration market is open (created now, on the live code)", "still to resolve", async () => (await condMgr.connect(mm).createConditionWithMetadata(...durationArgs())).wait(), { blocks: 40 }],
  ];
  for (const [label, needle, change, scan] of endToEnd) {
    await snapshotted(async () => {
      await change();
      const block = await ethers.provider.getBlockNumber();
      err = await refusal(() => runUpgrade({ diamond: d, scan: scan || liveScan }), needle);
      check(err === null && (await ethers.provider.getBlockNumber()) === block, `refuses before sending anything when ${label}${err ? `: ${err}` : ""}`);
      if (scan) {
        const allowed = await outcome(() => runUpgrade({ diamond: d, dryRun: true, scan, allowPendingMiningDuration: true }));
        check(allowed === "OK", `with ALLOW_PENDING_MINING_DURATION the same plan passes the pre-flight (${allowed})`);
      }
    });
  }
  // The way out the refusal names: cancel the market and void it, then the pre-flight passes.
  await snapshotted(async () => {
    const args = durationArgs();
    const [conditionId] = await condMgr.connect(mm).callStatic.createConditionWithMetadata(...args);
    await (await condMgr.connect(mm).createConditionWithMetadata(...args)).wait();
    await (await condMgr.connect(mm).cancelCondition(conditionId)).wait();
    await (await condMgr.connect(ownerSigner).voidCondition(conditionId)).wait();
    const voided = await outcome(() => runUpgrade({ diamond: d, dryRun: true, scan: { blocks: 40 } }));
    check(voided === "OK", `a MiningDuration market cancelled and voided no longer stops the pre-flight (${voided})`);
  });

  // ---------------------------------------------------------------- the world
  section("World: traders, an operator holding positions, an outside ERC-1155 and a resolver wallet");
  const { chainId } = await ethers.provider.getNetwork();
  const domain = { name: "Doefin Exchange", version: "3", chainId, verifyingContract: d };
  check(ethers.utils._TypedDataEncoder.hashDomain(domain) === (await (await at("SignatureVerifierFacet")).getDomainSeparator()), "EIP-712 domain matches the Diamond's");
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
  const wallet = await (await ethers.getContractFactory("CallbackWallet")).deploy();
  await deal(token, wallet.address, 10_000n * U);
  await (await wallet.execute(token, collateral.interface.encodeFunctionData("approve", [d, MAX]))).wait();
  const outside = await (await ethers.getContractFactory("ERC1155Mock")).deploy();
  await (await outside.mint(T.address, 1, 100, "0x")).wait();

  const expiry = (await ethers.provider.getBlock("latest")).timestamp + 7 * 86400;
  let salt = BigInt(startMs) << 64n;
  const ord = (maker, position, side, amount, price, signer = maker) => ({
    salt: (salt++).toString(),
    maker: maker.address,
    signer: signer.address,
    positionId: pad(position),
    collateralToken: token,
    side,
    amount: amount.toString(),
    pricePerToken: price.toString(),
    expiration: expiry,
    nonce: 0,
  });
  const sign = (signer, order) => signer._signTypedData(domain, ORDER_TYPE, order);
  /** Split 1000 units of `conditionId` and give T, M and the operator 100 of each outcome. */
  const fundMarket = async (conditionId) => {
    await (await ctf.connect(mm).splitPosition(token, H0, conditionId, [1, 2], (1000n * U).toString())).wait();
    const [market] = await marketData.getMarketsByCondition(conditionId);
    if (!market || market.partitions.map(Number).join() !== "1,2") throw new Error(`The split of ${conditionId} registered no binary market`);
    const [A, B] = market.positionIds;
    for (const to of [T.address, M.address, operatorAddress]) for (const pos of [A, B]) await (await erc1155.connect(mm).safeTransferFrom(mm.address, to, pos, (100n * U).toString(), "0x")).wait();
    return { conditionId, A, B };
  };
  /** A condition the owner creates with `resolver` reporting its payouts. */
  const ownerCondition = async (resolver) => {
    const questionId = ethers.utils.id(tag());
    await (await condMgr.connect(ownerSigner).createCondition(resolver, questionId, 2, "ipfs://scrum492-r2")).wait();
    return { questionId, id: ethers.utils.solidityKeccak256(["address", "bytes32", "uint8"], [resolver, questionId, 2]) };
  };
  const difficultyArgs = (target) => [0, ethers.utils.defaultAbiCoder.encode(["uint256", "uint256"], [100_000_000_000_000n, target]), 2, "ipfs://scrum492-r2", ethers.utils.id(tag())];
  const createDifficulty = (target) => outcome(() => condMgr.connect(mm).createConditionWithMetadata(...difficultyArgs(target)));
  const p4 = (U * 4n) / 10n;
  const p6 = (U * 6n) / 10n;
  const fee = (U * 4n * FEE_BPS) / 100000n; // 40 bps of 0.4 U
  const matchArgs = async (taker, takerOrder, legs) => [
    takerOrder,
    await sign(taker, takerOrder),
    0,
    legs.map((l) => l.order),
    await Promise.all(legs.map((l) => sign(l.signer, l.order))),
    legs.map((l) => l.type ?? 0),
    legs.reduce((n, l) => n + BigInt(l.fill), 0n).toString(),
    legs.map((l) => l.fill.toString()),
    legs.map((l) => (l.takerFee ?? 0n).toString()),
    legs.map((l) => (l.makerFee ?? 0n).toString()),
  ];
  const sendMatch = async (args) => outcome(() => settlement.connect(operator).matchOrders(...args, { gasLimit: 6_000_000 }));
  const complementary = (mkt, f = 0n) => matchArgs(T, ord(T, mkt.A, BUY, U, p4), [{ signer: M, order: ord(M, mkt.A, SELL, U, p4), fill: U, takerFee: f, makerFee: f }]);
  const mint = (mkt) => matchArgs(T, ord(T, mkt.A, BUY, U, p4), [{ signer: M, order: ord(M, mkt.B, BUY, U, p6), fill: U }]);
  const merge = (mkt) => matchArgs(T, ord(T, mkt.A, SELL, U, p4), [{ signer: M, order: ord(M, mkt.B, SELL, U, p6), fill: U }]);
  const bal = async (who) => toBigInt(await collateral.balanceOf(who));
  const bank = async () => toBigInt(await adminConfig.getAccruedFees(token));

  /** DOE-16: what a fillOrder buy of 1 at 0.4 with a 40 bps fee moves. */
  const fillBuy = (mkt) =>
    snapshotted(async () => {
      const o = ord(M, mkt.A, BUY, U, p4);
      const [m0, op0, b0] = [await bal(M.address), await bal(operatorAddress), await bank()];
      const result = await outcome(async () => settlement.connect(operator).fillOrder(o, await sign(M, o), 0, U.toString(), fee.toString(), { gasLimit: 3_000_000 }));
      return { result, buyer: m0 - (await bal(M.address)), operator: (await bal(operatorAddress)) - op0, bank: (await bank()) - b0 };
    });
  /** DOE-26: the resolver wallet buys from M (matchOrders) or the operator (fillOrder); its callback reports payouts. */
  const resolverMarket = async () => {
    const cond = await ownerCondition(wallet.address);
    const mkt = await fundMarket(cond.id);
    return { ...mkt, report: ctf.interface.encodeFunctionData("reportPayouts", [cond.questionId, [1, 0]]) };
  };
  const walletBuys = async (mkt, path, swallow = false) =>
    snapshotted(async () => {
      const buy = ord(wallet, mkt.A, BUY, U, p4, T); // EIP-1271: T signs, the wallet approves any signature
      const viaMatch = await matchArgs(M, ord(M, mkt.A, SELL, U, p4), [{ signer: T, order: buy, fill: U, type: 1 }]);
      const viaFill = [buy, await sign(T, buy), 1, U.toString(), "0", { gasLimit: 3_000_000 }];
      await (await wallet.setCallback(d, mkt.report, swallow)).wait();
      const result = path === "matchOrders" ? await sendMatch(viaMatch) : await outcome(() => settlement.connect(operator).fillOrder(...viaFill));
      const numerators = (await ctf.getPayoutNumerators(mkt.conditionId)).map(Number);
      return { result, resolved: numerators.some((n) => n > 0), callback: await wallet.callbackSucceeded(), bought: toBigInt(await erc1155.balanceOf(wallet.address, mkt.A)) };
    });
  /** DOE-18: the creator cancels a condition its resolver has reported. */
  const cancelResolved = () =>
    snapshotted(async () => {
      const resolver = await newTrader();
      const cond = await ownerCondition(resolver.address);
      await (await ctf.connect(resolver).reportPayouts(cond.questionId, [1, 0])).wait();
      const result = await outcome(() => condMgr.connect(ownerSigner).cancelCondition(cond.id));
      return { result, active: (await condMgr.getCondition(cond.id)).active };
    });
  /** Seconds between the oracle's tip and the latest fork block. */
  const tipAge = async () => (await ethers.provider.getBlock("latest")).timestamp - tipTime;
  /** DOE-27: creation in a block whose time is `age` seconds after the oracle's tip; null if that time has passed. */
  const createAtAge = async (age, target) => {
    if (age <= (await tipAge())) return null;
    return snapshotted(async () => {
      await network.provider.send("evm_setNextBlockTimestamp", [tipTime + age]);
      return createDifficulty(target);
    });
  };
  /** Creation in the next block, a few seconds on: the oracle as fresh as it is. */
  const createNow = async (target) => createAtAge((await tipAge()) + 5, target);
  const outsideTransfer = () =>
    snapshotted(async () => ({ single: await outcome(() => outside.connect(T).safeTransferFrom(T.address, d, 1, 10, "0x")), batch: await outcome(() => outside.connect(T).safeBatchTransferFrom(T.address, d, [1], [10], "0x")) }));

  const nextPeriod = Math.floor(tipHeight / PERIOD) + 1;
  const deciding = nextPeriod * PERIOD - 1;
  const toDeciding = deciding - tipHeight;
  const farTarget = (nextPeriod + 1) * PERIOD; // a period the margin never reaches
  const L = await fundMarket((await ownerCondition(ownerAddress)).id);
  const R = await resolverMarket();

  // ---------------------------------------------------------------- before the cut
  section("Before the cut, on the live code");
  const durationBefore = await snapshotted(() => outcome(() => condMgr.connect(mm).createConditionWithMetadata(...durationArgs())));
  check(durationBefore === "OK", "a market maker creates a MiningDuration market — DOE-23");
  if (stalenessBefore > 3660) {
    const stale = await createAtAge(3660, farTarget);
    if (stale === null) console.log(`  SKIP  creation with the tip 61 minutes old: it is already ${await tipAge()} s old`);
    else check(stale === "OK", `a difficulty market is created with the oracle's tip 61 minutes old (limit ${stalenessBefore} s) — DOE-27`);
  }
  const cancelBefore = await cancelResolved();
  check(cancelBefore.result === "OK" && cancelBefore.active === false, "a resolved condition is cancelled: it is resolved and cancelled at once — DOE-18");
  const fillBefore = await fillBuy(L);
  check(fillBefore.result === "OK" && fillBefore.buyer === (U * 4n) / 10n && fillBefore.operator === (U * 4n) / 10n - fee && fillBefore.bank === fee, `a fillOrder buyer pays ${fillBefore.buyer} and the operator receives ${fillBefore.operator}: the fee comes out of the operator's side — DOE-16`);
  const raceBefore = await walletBuys(R, "matchOrders");
  check(raceBefore.result === "OK" && raceBefore.resolved && raceBefore.bought === U, "a resolver buys through matchOrders and resolves the market from its callback, in one transaction — DOE-26");
  const raceFillBefore = await walletBuys(R, "fillOrder");
  check(raceFillBefore.result === "OK" && raceFillBefore.resolved, "and the same through fillOrder — DOE-26");
  const outsideBefore = await outsideTransfer();
  check(outsideBefore.single === "OK" && outsideBefore.batch === "OK", "an outside ERC-1155 token sent to the Diamond is accepted, and stuck — DOE-25");
  check((await loupe.supportsInterface(RECEIVER_INTERFACE_ID)) && !(await loupe.supportsInterface(marketDataId)), "the Diamond claims the receiver interface, not IMarketData — DOE-25, DOE-17");

  // ---------------------------------------------------------------- the cut
  section("The cut and the staleness limit, one transaction through the real owner Safe");
  const recordDir = fs.mkdtempSync(path.join(os.tmpdir(), "scrum492-r2-rehearsal-"));
  const routingBefore = await readRouting(loupe);
  const facetCountBefore = (await loupe.facets()).length;
  const cutGas = [];
  const safeClient = forkSafeClient(cutGas);
  const upgrade = await runUpgrade({ diamond: d, recordDir, safeClient, scan: liveScan });
  const rec = JSON.parse(fs.readFileSync(upgrade.recordFile, "utf8"));
  check(rec.postCheck.ok === true, `record written and post-check passed (${rec.postCheck.notes.join("; ") || "no notes"})`);
  const cutSelector = cutter.interface.getSighash("diamondCut");
  const stalenessSelector = adminConfig.interface.getSighash("setMaxOracleStaleness");
  const expectedCalls = rec.maxOracleStaleness.setByThisCut ? [cutSelector, stalenessSelector] : [cutSelector];
  check(rec.cutRoute === "safe" && Boolean(rec.safeTxHash) && rec.calls.join() === expectedCalls.join(), `the cut${rec.maxOracleStaleness.setByThisCut ? " and setMaxOracleStaleness" : " (the staleness limit was already the target)"} executed as one Safe transaction through ${ownerAddress} (${safeSummary}), gas ${cutGas[0]}`);
  const removes = rec.cut.filter((c) => c.action === "Remove");
  check(
    rec.cut.filter((c) => c.action === "Replace").length === FACETS.length && removes.length === 1 && removes[0].functionSelectors.sort().join() === REMOVED.map((s) => s.selector).sort().join() && rec.cut.every((c) => c.action !== "Add"),
    `the record's cut is ${FACETS.length} Replace entries and one Remove of ${REMOVED.map((s) => s.name).join(", ")}`
  );
  check(
    REMOVED.every((s) => rec.previousRouting[s.selector] === receiverFacet) && Object.keys(rec.previousRouting).length === plans.reduce((n, p) => n + p.selectors.length, 0) + REMOVED.length,
    `previousRouting has all ${Object.keys(rec.previousRouting).length} selectors of the cut, the removed ones on ${receiverFacet}`
  );
  check(rec.maxOracleStaleness.before === stalenessBefore && rec.maxOracleStaleness.after === TARGET_MAX_ORACLE_STALENESS && rec.init.address && rec.preflight.miningDurationScan.found.length === 0, `the record names the init ${rec.init.address}, staleness ${rec.maxOracleStaleness.before} → ${rec.maxOracleStaleness.after} and the scan ${rec.preflight.miningDurationScan.from}..${rec.preflight.miningDurationScan.to}`);
  let runtimeMatches = true;
  for (const spec of FACETS) runtimeMatches = runtimeMatches && ethers.utils.keccak256(await ethers.provider.getCode(rec.facets[spec.key])) === rec.runtime[spec.key].keccak;
  check(runtimeMatches && ethers.utils.keccak256(await ethers.provider.getCode(rec.init.address)) === rec.runtime.init.keccak, "every new facet and the init on the fork have the runtime keccak the record states");
  const keptSha = crypto.createHash("sha256").update(zlib.gunzipSync(fs.readFileSync(upgrade.keptBuildInfo))).digest("hex");
  check(keptSha === rec.build.sha256, `the build-info kept beside the record is the build's (${(fs.statSync(upgrade.keptBuildInfo).size / 1e6).toFixed(1)} MB gzipped)`);
  err = await refusal(() => runUpgrade({ diamond: d, dryRun: true, scan: liveScan }), "looks applied already");
  check(err === null, `a second run refuses: the cut is already applied${err ? `: ${err}` : ""}`);

  // ---------------------------------------------------------------- after the cut
  section("After the cut: routing, ERC-165 (DOE-25, DOE-17)");
  const routingAfterCut = await readRouting(loupe);
  const wanted = Object.fromEntries(plans.flatMap((p) => p.selectors.map((s) => [s.selector, rec.facets[p.key].toLowerCase()])));
  const moved = routingDiff(routingBefore, routingAfterCut);
  check(
    moved.join() === [...Object.keys(wanted), ...REMOVED.map((s) => s.selector)].sort().join() && Object.entries(wanted).every(([sel, f]) => routingAfterCut[sel] === f) && REMOVED.every((s) => !(s.selector in routingAfterCut)),
    `exactly the ${moved.length} selectors of the cut moved: ${Object.keys(wanted).length} to their new facets, ${REMOVED.length} removed`
  );
  check((await loupe.facets()).length === facetCountBefore - 1 && ![...plans.map((p) => p.oldFacets[0]), receiverFacet].some((f) => Object.values(routingAfterCut).includes(f)), `the old facets and the receiver facet are gone from the loupe: ${facetCountBefore} → ${facetCountBefore - 1} facets`);
  const outsideAfter = await outsideTransfer();
  check(outsideAfter.single !== "OK" && outsideAfter.batch !== "OK", `an outside ERC-1155 token sent to the Diamond is refused (${outsideAfter.single}) — DOE-25`);
  check(!(await loupe.supportsInterface(RECEIVER_INTERFACE_ID)) && (await loupe.supportsInterface(marketDataId)), `the Diamond no longer claims the receiver interface and claims IMarketData ${marketDataId} — DOE-25, DOE-17`);

  section("After the cut: market creation (DOE-23, DOE-27)");
  const durationAfter = await outcome(() => condMgr.connect(mm).createConditionWithMetadata(...durationArgs()));
  check(durationAfter === "OracleAdapter_QuestionTypeDisabled", `a MiningDuration market is refused: ${durationAfter} — DOE-23`);
  check((await adminConfig.getMaxOracleStaleness()) === TARGET_MAX_ORACLE_STALENESS, `the staleness limit is ${TARGET_MAX_ORACLE_STALENESS} s`);
  const fresh = (await tipAge()) + 5 <= TARGET_MAX_ORACLE_STALENESS;
  if (fresh) {
    const staleAfter = await createAtAge(TARGET_MAX_ORACLE_STALENESS + 1, farTarget);
    check(staleAfter === "OracleAdapter_OracleStale", `with the oracle's tip an hour and a second old, creation is refused: ${staleAfter} — DOE-27`);
    const nextTarget = nextPeriod * PERIOD;
    const expected = toDeciding <= MARGIN ? "OracleAdapter_DifficultyAlreadyDecided" : "OK";
    const near = await createNow(nextTarget);
    check(near === expected, `the tip ${tipHeight} is ${toDeciding} blocks before deciding block ${deciding}: a market on the next period (target ${nextTarget}) is ${expected === "OK" ? "created" : "refused"} (${near}), as the 36-block margin says — DOE-27`);
    const far = await createNow(farTarget);
    check(far === "OK", `a market on the period after (target ${farTarget}) is created`);
  } else {
    const staleNow = await createNow(farTarget);
    check(staleNow === "OracleAdapter_OracleStale", `the oracle's tip is ${await tipAge()} s old, past the ${TARGET_MAX_ORACLE_STALENESS} s limit: creation is refused (${staleNow}) — DOE-27. The margin at the real tip is left to the unit tests`);
  }

  section("After the cut: cancel (DOE-18), operator fills (DOE-16), resolution during settlement (DOE-26)");
  const cancelAfter = await cancelResolved();
  check(cancelAfter.result === "ConditionAlreadyResolved" && cancelAfter.active === true, `a resolved condition cannot be cancelled: ${cancelAfter.result}, still active — DOE-18`);
  const fillAfter = await fillBuy(L);
  check(fillAfter.result === "OK" && fillAfter.buyer === (U * 4n) / 10n + fee && fillAfter.operator === (U * 4n) / 10n && fillAfter.bank === fee, `a fillOrder buyer pays ${fillAfter.buyer} (price plus fee) and the operator receives ${fillAfter.operator}, as through matchOrders — DOE-16`);
  for (const path of ["matchOrders", "fillOrder"]) {
    const race = await walletBuys(R, path);
    check(race.result === "ReentrantCall" && !race.resolved && race.bought === 0n, `a resolver buying through ${path} cannot resolve from its callback: ${race.result}, the market unresolved — DOE-26`);
  }
  const swallowed = await walletBuys(R, "matchOrders", true);
  check(swallowed.result === "OK" && !swallowed.callback && !swallowed.resolved && swallowed.bought === U, "a callback that ignores the failure: the trade settles on an unresolved market — DOE-26");

  section("After the cut: settlement (regression)");
  const bankBefore = await bank();
  check((await sendMatch(await complementary(L, fee))) === "OK" && (await bank()) === bankBefore + 2n * fee, `Complementary settles and accrues its fees (${2n * fee})`);
  check((await sendMatch(await mint(L))) === "OK", "Mint settles");
  check((await sendMatch(await merge(L))) === "OK", "Merge settles");
  if (fresh) {
    const created = await outcome(() => condMgr.connect(mm).createConditionWithMetadata(...difficultyArgs(farTarget)));
    check(created === "OK", `a difficulty market on target ${farTarget} is created after the cut`);
  }

  // ---------------------------------------------------------------- MultiSend atomicity and rollback
  section("Rollback, from the record");
  const byFacet = {};
  for (const [selector, facet] of Object.entries(rec.previousRouting)) (byFacet[facet] ||= []).push(selector);
  const reverse = Object.entries(byFacet).map(([facet, selectors]) => ({ facetAddress: facet, action: facet === receiverFacet ? FacetCutAction.Add : FacetCutAction.Replace, functionSelectors: selectors }));
  const reverseTx = { to: d, data: cutter.interface.encodeFunctionData("diamondCut", [reverse, Z, "0x"]) };
  const restoreStaleness = (value) => ({ to: d, data: adminConfig.interface.encodeFunctionData("setMaxOracleStaleness", [value]) });
  await snapshotted(async () => {
    const failing = await outcome(() => safeClient.proposeAndExecute({ safeAddress: ownerAddress, transactions: [reverseTx, restoreStaleness(TARGET_MAX_ORACLE_STALENESS)] }));
    check(failing !== "OK" && routingDiff(routingAfterCut, await readRouting(loupe)).length === 0, `a MultiSend whose second call fails (NoChangeRequired) applies neither: the reverse cut did not land (${failing})`);
  });
  await snapshotted(async () => {
    // Restore the limit only if the cut changed it: setting it to its current value reverts NoChangeRequired.
    await safeClient.proposeAndExecute({ safeAddress: ownerAddress, transactions: [reverseTx, ...(rec.maxOracleStaleness.setByThisCut ? [restoreStaleness(rec.maxOracleStaleness.before)] : [])] });
    const routing = await readRouting(loupe);
    check(routingDiff(routingBefore, routing).length === 0 && (await loupe.facets()).length === facetCountBefore, `the reverse cut (${reverse.length} entries) restores the routing exactly: all ${Object.keys(routing).length} selectors, ${facetCountBefore} facets`);
    check((await adminConfig.getMaxOracleStaleness()) === rec.maxOracleStaleness.before, `and the staleness limit is back at ${rec.maxOracleStaleness.before} s`);
    check(!(await loupe.supportsInterface(RECEIVER_INTERFACE_ID)) && (await loupe.supportsInterface(marketDataId)), "the ERC-165 flags stay as the init left them (the runbook says so)");
    check((await sendMatch(await complementary(L))) === "OK" && (await fillBuy(L)).result === "OK", "settlement works on the previous facets");
  });
  check(routingDiff(routingAfterCut, await readRouting(loupe)).length === 0, "outside the snapshots the cut is still in place");

  check(JSON.stringify(listDeployments()) === JSON.stringify(deploymentsBefore), "nothing was written under deployments/");
  fs.rmSync(recordDir, { recursive: true, force: true });

  console.log("\n==========================================================");
  console.log(`  Fork block: ${fork.blockNumber}, oracle tip ${tipHeight} (${toDeciding} blocks before deciding block ${deciding})`);
  console.log(`  Build:      ${build.id} (${build.sources} sources, solc ${build.solc})`);
  for (const spec of FACETS) console.log(`  ${spec.name.padEnd(24)} ${rec.runtime[spec.key].bytes} bytes, runtime keccak ${rec.runtime[spec.key].keccak}`);
  console.log(`  ${"CertiKRound2Init".padEnd(24)} ${rec.runtime.init.bytes} bytes, runtime keccak ${rec.runtime.init.keccak}`);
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
