/* global ethers */
/**
 * SCRUM-492 (CertiK DOE-01, DOE-14) — the admin scripts' owner route (scripts/lib/owner-call.js),
 * rehearsed on a fork of Base Sepolia as it is live: the AccessManager owns the Diamond, the owner Safe
 * is 2-of-3 (its signers impersonated; a batch goes through MultiSendCallOnly as protocol-kit sends it).
 * Checks, in order:
 *   - the route is read from the owner: manager, Safe, account;
 *   - through the manager: an immediate call runs at once and writes no ledger entry; a delayed call is
 *     scheduled, then "waiting" without sending anything, then executed after 3 hours and closed in the
 *     ledger; one batch mixes an immediate call and schedules in one Safe transaction, and a later run
 *     executes them in one;
 *   - refusals before anything is sent: a call the Diamond would refuse (now, for a delayed one), DRY_RUN;
 *   - cancelCondition: the condition's creator sends it directly, anyone else through the manager;
 *   - a Safe owner (the Diamond handed back on the fork): one Safe transaction, a batch in one;
 *   - an owner account: a plain transaction, and a refusal for another account.
 *
 * Run:  npm run governance:rehearse:owner-call      Needs BASE_SEPOLIA_RPC_ENDPOINT; FORK_BLOCK_NUMBER pins it.
 * Never sends anything to a live network and writes nothing under deployments/.
 */

const hre = require("hardhat");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { ownerCalls, ownerCall, ownerKind, isDone } = require("../lib/owner-call");
const { latestSetupRecord, diamondInterface } = require("./operation.js");
const { forkBaseSepolia, forkSafeClient, increase, refusal, SAFE_ABI } = require("./rehearse-governance-fork.js");
const { BASE_SEPOLIA_DIAMOND } = require("../upgrades/upgrade-scrum521-oracle-reorg-underflow.js");
const { COLLATERALS, impersonate } = require("../upgrades/upgrade-scrum559-market-orders.js");

const { network } = hre;
const HOUR = 3600;
const PERIOD = 2016;

let passed = 0;
const failed = [];
function check(ok, msg) {
  if (ok) passed++;
  else failed.push(msg);
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${msg}`);
}
const section = (title) => console.log(`\n=== ${title} ===`);
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

function diamondEvents(receipt, diamond, name) {
  const iface = diamondInterface();
  return receipt.logs
    .filter((l) => same(l.address, diamond))
    .map((l) => {
      try {
        return iface.parseLog(l);
      } catch {
        return null;
      }
    })
    .filter((e) => e && e.name === name);
}

async function main() {
  if (network.name !== "hardhat") throw new Error(`Run on the in-process hardhat network (the script forks Base Sepolia itself), not "${network.name}"`);
  for (const k of ["DRY_RUN", "SAFE_ADDRESS", "DIAMOND_ADDRESS"]) delete process.env[k];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "scrum492-owner-call-"));
  const ledgerFile = path.join(tmp, "governance-operations.json");
  const ledger = () => (fs.existsSync(ledgerFile) ? JSON.parse(fs.readFileSync(ledgerFile, "utf8")).operations : []);

  const fork = await forkBaseSepolia();
  const d = BASE_SEPOLIA_DIAMOND;
  const diamond = new ethers.Contract(d, diamondInterface(), ethers.provider);
  const manager = await diamond.owner();
  const record = latestSetupRecord(path.join(hre.config.paths.root, "deployments", "baseSepolia"));
  check(record && same(record.manager, manager), `the fork's owner is the live manager ${manager}`);
  const ownerSafe = record.ownerSafe.address;
  const safe = new ethers.Contract(ownerSafe, SAFE_ABI, ethers.provider);
  const signers = await safe.getOwners();
  const threshold = (await safe.getThreshold()).toNumber();
  console.log(`Fork of Base Sepolia at block ${fork.blockNumber}; Diamond ${d}; owner Safe ${ownerSafe} ${threshold}-of-${signers.length}`);
  const signer = await impersonate(signers[0]);
  const client = forkSafeClient();
  const base = { diamond: d, signer, safeAddress: ownerSafe, safeClient: client, ledgerFile };
  const nonce = async () => (await safe.nonce()).toNumber();
  const operatorBefore = await diamond.getOperator();

  section("Routes");
  check((await ownerKind(manager)) === "manager", "the manager is read as the manager");
  check((await ownerKind(ownerSafe)) === "safe", "the owner Safe is read as a Safe");
  check((await ownerKind(signers[0])) === "account", "a signer is read as an account");
  check(threshold >= 2, `the owner Safe needs ${threshold} signatures, as live`);

  section("Immediate, through the manager");
  let r = await ownerCall({ ...base, fn: "pauseTrading", args: [] });
  check(r.status === "done" && r.route === "AccessManager" && (await diamond.isTradingPaused()) === true, "pauseTrading runs at once through the manager");
  r = await ownerCall({ ...base, fn: "unpauseTrading", args: [] });
  check(r.status === "done" && (await diamond.isTradingPaused()) === false, "unpauseTrading runs at once");
  check(!fs.existsSync(ledgerFile), "immediate calls write no ledger entry");

  section("Refusals, before anything is sent");
  let n = await nonce();
  check((await refusal(() => ownerCall({ ...base, fn: "withdrawFees", args: [COLLATERALS.mUSDT, ethers.constants.MaxUint256.sub(1)] }), "InsufficientAccruedFees")) === null, "an immediate call the Diamond refuses is not sent");
  check((await refusal(() => ownerCall({ ...base, fn: "addCollateralToken", args: [COLLATERALS.mUSDT, 1_000_000] }), "TokenAlreadyAllowed")) === null, "a delayed call the Diamond would refuse now is not scheduled");
  const mm = ethers.Wallet.createRandom().connect(ethers.provider);
  r = await ownerCall({ ...base, fn: "addMarketMaker", args: [mm.address], dryRun: true });
  check(r.status === "dry-run" && Number(await (new ethers.Contract(manager, ["function getSchedule(bytes32) view returns (uint48)"], ethers.provider)).getSchedule(r.operationId)) === 0, "DRY_RUN schedules nothing");
  check((await nonce()) === n && ledger().length === 0, "no Safe transaction and no ledger entry so far");

  section("Delayed, through the manager");
  r = await ownerCall({ ...base, fn: "addMarketMaker", args: [mm.address] });
  const now = (await ethers.provider.getBlock("latest")).timestamp;
  check(r.status === "scheduled" && Math.abs(r.executableAt - (now + 3 * HOUR)) <= 2, "addMarketMaker is scheduled for 3 hours on");
  check(ledger().length === 1 && ledger()[0].operationId === r.operationId && ledger()[0].state === "scheduled", "the ledger holds it, scheduled");
  n = await nonce();
  r = await ownerCall({ ...base, fn: "addMarketMaker", args: [mm.address] });
  check(r.status === "waiting" && (await nonce()) === n && (await diamond.isMarketMaker(mm.address)) === false, "a run before the delay waits and sends nothing");
  await increase(3 * HOUR);
  r = await ownerCall({ ...base, fn: "addMarketMaker", args: [mm.address] });
  check(r.status === "done" && (await diamond.isMarketMaker(mm.address)) === true, "a run after the delay executes it");
  check(ledger()[0].state === "executed" && ledger()[0].executeTx === r.txHash, "the ledger closes it");

  section("A batch, one Safe transaction per run");
  const [payer] = await ethers.getSigners();
  const token = await (await ethers.getContractFactory("MockERC20", payer)).deploy("Owner-call rehearsal", "OCR", 6);
  await token.deployed();
  const questionId = ethers.utils.id(`scrum492-owner-call-${Date.now()}`);
  const delayed = [
    { fn: "addCollateralToken", args: [token.address, "1000000"] },
    { fn: "createCondition", args: [d, questionId, 2, "ipfs://scrum492-owner-call"] },
    { fn: "setMaxOracleStaleness", args: [0] },
  ];
  n = await nonce();
  let rs = await ownerCalls({ ...base, calls: [{ fn: "pauseTrading", args: [] }, ...delayed] });
  check(rs.map((x) => x.status).join() === "done,scheduled,scheduled,scheduled", "one immediate call and three schedules in one batch");
  check((await nonce()) === n + 1 && new Set(rs.map((x) => x.txHash)).size === 1, "the batch is one Safe transaction");
  check((await diamond.isTradingPaused()) === true && ledger().filter((x) => x.state === "scheduled").length === 3, "trading is paused and the three calls are in the ledger");
  await increase(3 * HOUR);
  rs = await ownerCalls({ ...base, calls: [...delayed, { fn: "unpauseTrading", args: [] }] });
  check(isDone(rs) && (await nonce()) === n + 2, "a run after the delay executes the three and unpauses in one Safe transaction");
  const created = diamondEvents(rs[1].receipt, d, "ConditionCreated");
  const conditionId = created[0]?.args.conditionId;
  check((await diamond.isAllowedCollateral(token.address)) === true && Number(await diamond.getMaxOracleStaleness()) === 0 && created.length === 1, "the token is allowed, the staleness limit is off, the condition exists");
  check(same(created[0]?.args.creator, manager) && (await diamond.isTradingPaused()) === false, "the condition's creator is the manager; trading runs");

  section("cancelCondition");
  r = await ownerCall({ ...base, fn: "cancelCondition", args: [conditionId], allowDirect: true });
  check(r.status === "done" && r.route === "AccessManager" && diamondEvents(r.receipt, d, "ConditionCancelled").length === 1, "a condition the signer did not create is cancelled through the manager, at once");
  await network.provider.send("hardhat_setBalance", [mm.address, "0x56BC75E2D63100000"]);
  const tip = (await diamond.getLatestBlockHeader()).blockNumber.toNumber();
  const target = (Math.floor(tip / PERIOD) + 2) * PERIOD;
  const args = [0, ethers.utils.defaultAbiCoder.encode(["uint256", "uint256"], [100_000_000_000_000n, target]), 2, "ipfs://scrum492-owner-call", ethers.utils.id(`mm-${Date.now()}`)];
  const [ownId] = await diamond.connect(mm).callStatic.createConditionWithMetadata(...args);
  await (await diamond.connect(mm).createConditionWithMetadata(...args)).wait();
  n = await nonce();
  r = await ownerCall({ ...base, signer: mm, fn: "cancelCondition", args: [ownId], allowDirect: true });
  check(r.status === "done" && r.route.startsWith("signer") && (await nonce()) === n && diamondEvents(r.receipt, d, "ConditionCancelled").length === 1, "the creator cancels its own condition directly, without the Safe");

  section("A Safe owner");
  await (await diamond.connect(await impersonate(manager)).transferOwnership(ownerSafe)).wait(); // the fork only
  check(same(await diamond.owner(), ownerSafe), "the Diamond is handed back to the owner Safe on the fork");
  const mm2 = ethers.Wallet.createRandom().address;
  n = await nonce();
  r = await ownerCall({ ...base, fn: "addMarketMaker", args: [mm2] });
  check(r.status === "done" && r.route === "owner Safe" && (await diamond.isMarketMaker(mm2)) === true && (await nonce()) === n + 1, "addMarketMaker runs at once as one Safe transaction");
  rs = await ownerCalls({ ...base, calls: [{ fn: "removeMarketMaker", args: [mm.address] }, { fn: "removeMarketMaker", args: [mm2] }] });
  check(isDone(rs) && (await nonce()) === n + 2 && (await diamond.isMarketMaker(mm.address)) === false && (await diamond.isMarketMaker(mm2)) === false, "a batch of two runs as one Safe transaction");

  section("An owner account");
  r = await ownerCall({ ...base, fn: "transferOwnership", args: [signers[0]] });
  check(r.status === "done" && same(await diamond.owner(), signers[0]), "the Safe hands the Diamond to an account on the fork");
  n = await nonce();
  r = await ownerCall({ ...base, fn: "pauseTrading", args: [] });
  check(r.status === "done" && r.route === "owner account" && (await diamond.isTradingPaused()) === true && (await nonce()) === n, "the owner account pauses with a plain transaction");
  check((await refusal(() => ownerCall({ ...base, signer: mm, fn: "unpauseTrading", args: [] }), "is an account that is not this signer")) === null, "another account is refused before sending");
  await (await diamond.connect(signer).unpauseTrading()).wait();

  section("Unchanged");
  check((await diamond.getOperator()) === operatorBefore, "the operator is unchanged");

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n${passed} PASS, ${failed.length} FAIL`);
  if (failed.length) {
    failed.forEach((f) => console.log(`  FAIL ${f}`));
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
