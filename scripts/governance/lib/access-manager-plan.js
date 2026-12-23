/* global ethers, artifacts */
/**
 * SCRUM-492 (CertiK DOE-01, DOE-14) — who may call each owner-only function of the Diamond, and how
 * long the call waits. The one table the setup script, its rehearsal and the tests read.
 *
 * The Diamond's owner becomes an unmodified OpenZeppelin AccessManager (5.3.0). The Diamond's code
 * does not change: every owner-only function still checks msg.sender == owner(), and the owner is now
 * the manager, which forwards a call only when the caller holds the function's role and has waited
 * that role's delay. Nobody calls the Diamond's owner-only functions directly any more.
 *
 *   ADMIN (0)        owner Safe, delay D. The manager's own settings: roles, members, which role a
 *                    function needs. Also any Diamond function the table does not name (a function a
 *                    later cut adds starts there, behind the delay).
 *   DELAYED (1)      owner Safe, delay D. Everything that changes what users trade under or who is
 *                    trusted: upgrades, ownership, the operator, market makers, collaterals, fees, the
 *                    oracle's seed, voiding a market.
 *   IMMEDIATE (2)    owner Safe, no delay. Actions that only stop something or pay out to the fee
 *                    receiver already in place: unpause, cancel a market, remove a market maker or a
 *                    collateral, withdraw accrued fees.
 *   GUARDIAN (3)     guardian Safe and owner Safe, no delay. pauseTrading. The guardian can also
 *                    cancel any delayed call before it runs, including a change to the manager's own
 *                    settings, except the removal of a guardian (revokeRole): a guardian cannot keep
 *                    itself in place. Removing one takes the full delay, in public.
 *
 * D is 7 days on Base mainnet and 3 hours on Base Sepolia. A delayed call is scheduled (an
 * OperationScheduled event names the target, the calldata and the time it becomes executable), can
 * be executed from then for AccessManager.expiration() (1 week), and is otherwise void.
 *
 * The guardian's lookup for the manager's own settings: AccessManager authorises those calls by its
 * fixed admin rules and ignores getTargetFunctionRole(manager, selector); cancel() is the only reader
 * of that mapping for them. Mapping them to DELAYED therefore only makes DELAYED's guardian able to
 * cancel them.
 *
 * Market makers (createConditionWithMetadata, cancelling their own markets), the operator (matchOrders,
 * fillOrder) and everyone (headers, root collectPositionFees, split, merge, redeem) call the Diamond
 * directly, as before; none of them goes through the manager.
 */

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { execSync } = require("child_process");

const ADMIN_ROLE = 0;
const ROLE = { DELAYED: 1, IMMEDIATE: 2, GUARDIAN: 3 };
const ROLE_LABEL = { [ROLE.DELAYED]: "DELAYED_ADMIN", [ROLE.IMMEDIATE]: "IMMEDIATE_ADMIN", [ROLE.GUARDIAN]: "GUARDIAN" };
const ROLE_NAME = { [ADMIN_ROLE]: "ADMIN", [ROLE.DELAYED]: "DELAYED", [ROLE.IMMEDIATE]: "IMMEDIATE", [ROLE.GUARDIAN]: "GUARDIAN" };

const HOUR = 3600;
const DAY = 24 * HOUR;
/** The delay of every scheduled call, by network. */
const DELAY_BY_NETWORK = { base: 7 * DAY, baseSepolia: 3 * HOUR, hardhat: 3 * HOUR };

/** Every owner-only function of the Diamond: contract (artifact name), function, role, why. */
const DIAMOND_FUNCTIONS = [
  ["DiamondCutFacet", "diamondCut", ROLE.DELAYED, "changes the code"],
  ["OwnershipFacet", "transferOwnership", ROLE.DELAYED, "moves every power below"],
  ["SettlementAdminFacet", "setOperator", ROLE.DELAYED, "the operator settles every trade"],
  ["AccessControlFacet", "addMarketMaker", ROLE.DELAYED, "a market maker creates markets"],
  ["AdminConfigFacet", "addCollateralToken", ROLE.DELAYED, "what users can trade in"],
  ["AdminConfigFacet", "setFeeReceiver", ROLE.DELAYED, "where withdrawn fees go"],
  ["AdminConfigFacet", "setResolutionFeeBps", ROLE.DELAYED, "a fee users pay"],
  ["AdminConfigFacet", "setMaxFeeRate", ROLE.DELAYED, "the trading-fee ceiling"],
  ["AdminConfigFacet", "setMaxOracleStaleness", ROLE.DELAYED, "the oracle-freshness rule for new markets"],
  ["AdminConfigFacet", "setTokenSymbol", ROLE.DELAYED, "what users see"],
  ["ConditionManagerFacet", "createCondition", ROLE.DELAYED, "a market with a resolver the owner names"],
  ["ConditionalTokensFacet", "prepareCondition", ROLE.DELAYED, "a condition with a resolver the owner names"],
  ["ConditionManagerFacet", "voidCondition", ROLE.DELAYED, "changes how a market pays out"],
  ["DoefinV1BlockHeaderOracle", "initializeBlockHeaderOracle", ROLE.DELAYED, "the oracle's seed"],
  ["DoefinV1BlockHeaderOracle", "recordPeriodStart", ROLE.DELAYED, "a timestamp the next retarget uses"],
  ["ConditionalTokensFacet", "collectPositionFees", ROLE.DELAYED, "the nested path moves protocol-owned positions"],
  ["SettlementAdminFacet", "unpauseTrading", ROLE.IMMEDIATE, "restarts trading under rules already public"],
  ["ConditionManagerFacet", "cancelCondition", ROLE.IMMEDIATE, "stops trading in one market"],
  ["AccessControlFacet", "removeMarketMaker", ROLE.IMMEDIATE, "takes a power away"],
  ["AdminConfigFacet", "removeCollateralToken", ROLE.IMMEDIATE, "stops trading in one token; split, merge and redeem never read the allow-list"],
  ["AdminConfigFacet", "withdrawFees", ROLE.IMMEDIATE, "pays accrued fees to the fee receiver set behind the delay"],
  ["SettlementAdminFacet", "pauseTrading", ROLE.GUARDIAN, "stops trading"],
];

/**
 * The manager's own settings a guardian can cancel. revokeRole is left out on purpose (see above).
 * renounceRole, schedule, execute, cancel and multicall have their own rules and need no entry.
 */
const MANAGER_FUNCTIONS = [
  "grantRole",
  "setRoleAdmin",
  "setRoleGuardian",
  "setGrantDelay",
  "setTargetAdminDelay",
  "setTargetFunctionRole",
  "setTargetClosed",
  "updateAuthority",
  "labelRole",
];

/**
 * AccessManager comes from its own build (hardhat.governance.config.js), never from the Diamond's:
 * see that file for why. These helpers read that build from the main Hardhat runtime.
 */
const ROOT = path.join(__dirname, "..", "..", "..");
const GOVERNANCE_CONFIG = "hardhat.governance.config.js";
const GOVERNANCE_ARTIFACTS = path.join(ROOT, "governance", "artifacts");
const MANAGER_SOURCE = "@openzeppelin/contracts/access/manager/AccessManager.sol";
const MANAGER_ARTIFACT = path.join(GOVERNANCE_ARTIFACTS, MANAGER_SOURCE, "AccessManager.json");

/** Compile the governance build; a no-op when its cache is current. */
function compileGovernance({ clean = false } = {}) {
  const run = (task) => execSync(`npx hardhat --config ${GOVERNANCE_CONFIG} ${task}`, { cwd: ROOT, stdio: ["ignore", "pipe", "inherit"] });
  if (clean) run("clean");
  run("compile --quiet");
}

/**
 * The governance build, which must be clean (one build-info): its id, compiler, and AccessManager's
 * artifact with the runtime keccak. Compiles first unless `compile` is false.
 */
function readGovernanceBuild({ compile = true } = {}) {
  if (compile) compileGovernance();
  const dir = path.join(GOVERNANCE_ARTIFACTS, "build-info");
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".json")) : [];
  if (files.length !== 1) throw new Error(`Not a clean governance build: ${files.length} build-info files. Run: npx hardhat --config ${GOVERNANCE_CONFIG} clean && npx hardhat --config ${GOVERNANCE_CONFIG} compile`);
  const raw = fs.readFileSync(path.join(dir, files[0]));
  const info = JSON.parse(raw);
  const artifact = JSON.parse(fs.readFileSync(MANAGER_ARTIFACT, "utf8"));
  const built = info.output.contracts[MANAGER_SOURCE]?.AccessManager;
  if (!built || `0x${built.evm.deployedBytecode.object}` !== artifact.deployedBytecode) throw new Error("The AccessManager artifact does not match the governance build-info");
  const version = JSON.parse(fs.readFileSync(path.join(ROOT, "node_modules", "@openzeppelin", "contracts", "package.json"), "utf8")).version;
  return {
    id: info.id,
    file: path.join(dir, files[0]),
    solc: info.solcLongVersion,
    settings: info.input.settings,
    sha256: crypto.createHash("sha256").update(raw).digest("hex"),
    openzeppelin: version,
    artifact,
    runtimeKeccak: ethers.utils.keccak256(artifact.deployedBytecode),
    bytes: (artifact.deployedBytecode.length - 2) / 2,
  };
}

async function managerInterface() {
  return new ethers.utils.Interface(readGovernanceBuild({ compile: false }).artifact.abi);
}

/** A factory for AccessManager from the governance build. */
function managerFactory(signer, build = readGovernanceBuild()) {
  return new ethers.ContractFactory(build.artifact.abi, build.artifact.bytecode, signer);
}

/** An attached AccessManager. */
function managerAt(address, signerOrProvider) {
  return new ethers.Contract(address, readGovernanceBuild({ compile: false }).artifact.abi, signerOrProvider);
}

/** The table with selectors, read from this build's ABIs. */
async function resolveTable() {
  const interfaces = {};
  const diamond = [];
  for (const [contract, fn, role, why] of DIAMOND_FUNCTIONS) {
    interfaces[contract] ||= new ethers.utils.Interface((await artifacts.readArtifact(contract)).abi);
    const fragment = interfaces[contract].getFunction(fn);
    diamond.push({ contract, fn, signature: fragment.format(), selector: interfaces[contract].getSighash(fragment).toLowerCase(), role, why });
  }
  const m = await managerInterface();
  const manager = MANAGER_FUNCTIONS.map((fn) => ({ fn, signature: m.getFunction(fn).format(), selector: m.getSighash(fn).toLowerCase(), role: ROLE.DELAYED }));
  const revokeRole = m.getSighash("revokeRole").toLowerCase();
  return { diamond, manager, revokeRole };
}

/** The members the setup leaves, with their execution delays. Nobody else holds a role. */
function expectedMembers({ ownerSafe, guardianSafe, delay }) {
  return [
    { role: ADMIN_ROLE, account: ownerSafe, delay },
    { role: ROLE.DELAYED, account: ownerSafe, delay },
    { role: ROLE.IMMEDIATE, account: ownerSafe, delay: 0 },
    { role: ROLE.GUARDIAN, account: ownerSafe, delay: 0 },
    { role: ROLE.GUARDIAN, account: guardianSafe, delay: 0 },
  ];
}

/**
 * The calls, in order, that the deployer (the manager's initial admin) sends through multicall right
 * after deploying it. The last one gives up the deployer's own admin role.
 */
function configurationCalls({ iface, managerAddress, diamond, table, ownerSafe, guardianSafe, deployer, delay }) {
  const calls = [];
  const add = (fn, args) => calls.push({ fn, args, data: iface.encodeFunctionData(fn, args) });
  for (const [role, label] of Object.entries(ROLE_LABEL)) add("labelRole", [Number(role), label]);
  add("setRoleGuardian", [ROLE.DELAYED, ROLE.GUARDIAN]);
  for (const role of Object.values(ROLE)) {
    const selectors = table.diamond.filter((f) => f.role === role).map((f) => f.selector);
    if (selectors.length) add("setTargetFunctionRole", [diamond, selectors, role]);
  }
  add("setTargetFunctionRole", [managerAddress, table.manager.map((f) => f.selector), ROLE.DELAYED]);
  // ADMIN last among the grants: it is the role that can undo all of the above.
  const members = expectedMembers({ ownerSafe, guardianSafe, delay });
  for (const m of [...members.filter((x) => x.role !== ADMIN_ROLE), ...members.filter((x) => x.role === ADMIN_ROLE)]) add("grantRole", [m.role, m.account, m.delay]);
  add("renounceRole", [ADMIN_ROLE, deployer]);
  return calls;
}

const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const num = (x) => Number(x.toString());

/**
 * Everything the manager's state must say after setup, read back one value at a time. Returns the
 * problems found; an empty list means the manager is exactly the plan. `logs`, when given, are the
 * manager's logs from its deployment on: every RoleGranted must be a planned grant (or the deployer's
 * constructor grant, since renounced), every role change must be part of the plan, and nothing may
 * have been scheduled.
 */
async function checkManager({ manager, diamond, table, ownerSafe, guardianSafe, deployer, delay, logs }) {
  const problems = [];
  const expect = (ok, msg) => {
    if (!ok) problems.push(msg);
  };
  const members = expectedMembers({ ownerSafe, guardianSafe, delay });
  const accounts = [ownerSafe, guardianSafe, deployer].filter(Boolean);
  const now = (await manager.provider.getBlock("latest")).timestamp;
  const roles = [ADMIN_ROLE, ...Object.values(ROLE)];

  for (const role of roles) {
    for (const account of accounts) {
      const want = members.find((m) => m.role === role && same(m.account, account));
      const [since, currentDelay, pendingDelay, effect] = await manager.getAccess(role, account);
      const who = `${ROLE_NAME[role]} of ${account}`;
      if (want) {
        expect(num(since) !== 0 && num(since) <= now, `${who}: not an active member (since ${since})`);
        expect(num(currentDelay) === want.delay, `${who}: execution delay ${currentDelay}, expected ${want.delay}`);
        expect(num(pendingDelay) === 0 && num(effect) === 0, `${who}: a delay change is pending (${pendingDelay} at ${effect})`);
      } else {
        expect(num(since) === 0, `${who}: holds a role the plan does not give it`);
      }
    }
    expect(num(await manager.getRoleAdmin(role)) === ADMIN_ROLE, `${ROLE_NAME[role]}: admin role is not ADMIN`);
    expect(num(await manager.getRoleGrantDelay(role)) === 0, `${ROLE_NAME[role]}: grant delay is not 0`);
    const guardian = num(await manager.getRoleGuardian(role));
    const wantGuardian = role === ROLE.DELAYED ? ROLE.GUARDIAN : ADMIN_ROLE;
    expect(guardian === wantGuardian, `${ROLE_NAME[role]}: guardian role ${guardian}, expected ${wantGuardian}`);
  }

  for (const [target, entries, name] of [[diamond, table.diamond, "Diamond"], [manager.address, table.manager, "manager"]]) {
    expect(!(await manager.isTargetClosed(target)), `${name} target is closed`);
    expect(num(await manager.getTargetAdminDelay(target)) === 0, `${name} target admin delay is not 0`);
    for (const f of entries) {
      const role = num(await manager.getTargetFunctionRole(target, f.selector));
      expect(role === f.role, `${name}.${f.fn} (${f.selector}) needs role ${role}, expected ${f.role}`);
    }
  }
  expect(num(await manager.getTargetFunctionRole(manager.address, table.revokeRole)) === ADMIN_ROLE, "manager.revokeRole is mapped: a guardian could keep itself in place");

  // What each account can actually do on each Diamond function.
  for (const f of table.diamond) {
    for (const account of accounts) {
      const [immediate, wait] = await manager.canCall(account, diamond, f.selector);
      let want;
      if (same(account, ownerSafe)) want = f.role === ROLE.DELAYED ? [false, delay] : [true, 0];
      else if (same(account, guardianSafe)) want = f.role === ROLE.GUARDIAN ? [true, 0] : [false, 0];
      else want = [false, 0];
      expect(immediate === want[0] && num(wait) === want[1], `canCall(${account}, ${f.fn}) = (${immediate}, ${wait}), expected (${want[0]}, ${want[1]})`);
    }
  }

  if (logs) {
    const iface = manager.interface;
    const planned = new Set(members.map((m) => `${m.role}:${m.account.toLowerCase()}:${m.delay}`));
    let constructorGrant = false;
    for (const log of logs) {
      let ev;
      try {
        ev = iface.parseLog(log);
      } catch {
        problems.push(`unknown manager log ${log.topics[0]} in ${log.transactionHash}`);
        continue;
      }
      const a = ev.args;
      switch (ev.name) {
        case "RoleGranted": {
          const key = `${num(a.roleId)}:${a.account.toLowerCase()}:${num(a.delay)}`;
          if (num(a.roleId) === ADMIN_ROLE && same(a.account, deployer) && !constructorGrant) constructorGrant = true;
          else expect(planned.has(key) && a.newMember, `unplanned RoleGranted ${key} in ${log.transactionHash}`);
          break;
        }
        case "RoleRevoked":
          expect(num(a.roleId) === ADMIN_ROLE && same(a.account, deployer), `unplanned RoleRevoked ${a.roleId} ${a.account}`);
          break;
        case "RoleLabel":
        case "RoleGuardianChanged":
        case "TargetFunctionRoleUpdated":
          break; // their effect is read back above
        default:
          problems.push(`unplanned ${ev.name} in ${log.transactionHash}`);
      }
    }
    expect(constructorGrant, "no constructor RoleGranted for the deployer in the logs given");
  }
  return problems;
}

/**
 * The Diamond functions whose code checks the owner, found in a build's AST: a call to
 * LibDiamond.enforceIsContractOwner, or msg.sender compared with LibDiamond.contractOwner(), in the
 * function, its modifiers or any internal function it reaches. Returns selector → { contract, fn }
 * over the external and public functions of `contracts` (and their bases).
 */
function ownerGatedFunctions(buildInfo, contracts) {
  const byId = new Map();
  const walk = (node, visit) => {
    if (Array.isArray(node)) return node.forEach((n) => walk(n, visit));
    if (!node || typeof node !== "object") return;
    if (node.nodeType) visit(node);
    for (const value of Object.values(node)) if (value && typeof value === "object") walk(value, visit);
  };
  for (const source of Object.values(buildInfo.output.sources)) {
    walk(source.ast, (n) => {
      if (["ContractDefinition", "FunctionDefinition", "ModifierDefinition"].includes(n.nodeType)) byId.set(n.id, n);
    });
  }
  const definitions = [...byId.values()];
  const libDiamond = definitions.find((n) => n.nodeType === "ContractDefinition" && n.name === "LibDiamond");
  if (!libDiamond) throw new Error("LibDiamond is not in this build");
  const libFn = (name) => libDiamond.nodes.find((n) => n.nodeType === "FunctionDefinition" && n.name === name).id;
  const ENFORCE = libFn("enforceIsContractOwner");
  const OWNER = libFn("contractOwner");
  const callsOwner = (n) => n && n.nodeType === "FunctionCall" && n.expression && n.expression.referencedDeclaration === OWNER;

  const memo = new Map();
  function checksOwner(def, visiting = new Set()) {
    if (memo.has(def.id)) return memo.get(def.id);
    if (visiting.has(def.id)) return false;
    visiting.add(def.id);
    let found = false;
    walk(def, (n) => {
      if (found) return;
      if (n.referencedDeclaration === ENFORCE) found = true;
      else if (n.nodeType === "BinaryOperation" && ["==", "!="].includes(n.operator) && (callsOwner(n.leftExpression) || callsOwner(n.rightExpression))) found = true;
      else if (n.referencedDeclaration !== undefined && n.referencedDeclaration !== def.id) {
        const target = byId.get(n.referencedDeclaration);
        if (target && target.nodeType !== "ContractDefinition" && target.body && checksOwner(target, visiting)) found = true;
      }
    });
    visiting.delete(def.id);
    memo.set(def.id, found);
    return found;
  }

  const gated = {};
  for (const name of contracts) {
    const contract = definitions.find((n) => n.nodeType === "ContractDefinition" && n.name === name && n.contractKind === "contract");
    if (!contract) throw new Error(`${name} is not in this build`);
    const seen = new Set();
    for (const baseId of contract.linearizedBaseContracts) {
      for (const fn of byId.get(baseId).nodes.filter((n) => n.nodeType === "FunctionDefinition" && n.functionSelector)) {
        const selector = `0x${fn.functionSelector}`;
        if (seen.has(selector)) continue; // overridden by a more derived contract
        seen.add(selector);
        if (["external", "public"].includes(fn.visibility) && checksOwner(fn)) gated[selector] = { contract: name, fn: fn.name };
      }
    }
  }
  return gated;
}

module.exports = {
  ADMIN_ROLE,
  ROLE,
  ROLE_LABEL,
  ROLE_NAME,
  DELAY_BY_NETWORK,
  DIAMOND_FUNCTIONS,
  MANAGER_FUNCTIONS,
  GOVERNANCE_CONFIG,
  MANAGER_SOURCE,
  compileGovernance,
  readGovernanceBuild,
  managerInterface,
  managerFactory,
  managerAt,
  resolveTable,
  expectedMembers,
  configurationCalls,
  checkManager,
  ownerGatedFunctions,
};
