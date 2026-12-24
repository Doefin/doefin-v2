/* global ethers */
/**
 * SCRUM-492 (CertiK DOE-01, DOE-14) — create the guardian Safe on Base Sepolia: a Safe 1.4.1 (SafeL2,
 * the singleton the owner Safe runs on) whose signers share no key with the owner Safe. It can pause
 * trading and cancel pending changes once setup-access-manager.js names it; nothing else.
 *
 * The Safe is deployed the way the Safe app deploys one (protocol-kit's predicted Safe, canonical
 * factory and fallback handler), so the app lists it for its signers. Its address follows from the
 * signers, the threshold and SALT_NONCE, and is printed before anything is sent.
 *
 *   GUARDIAN_OWNERS=0x...,0x...   the guardian's signers
 *   GUARDIAN_THRESHOLD=1          signatures needed (1 is usual: it can only stop things)
 *   OWNER_SIGNERS=0x...,0x...     signers the owner Safe will have, besides its current ones; a
 *                                 guardian signer among them is refused
 *   SALT_NONCE=492                DRY_RUN=true prints the address and sends nothing
 *
 *   npx hardhat run scripts/governance/create-guardian-safe.js --network baseSepolia
 */

const hre = require("hardhat");
const path = require("path");
const { networkConfig } = require("../upgrades/upgrade-scrum521-oracle-reorg-underflow.js");
const { gitProvenance, writeRecord } = require("../upgrades/upgrade-scrum559-market-orders.js");
const { refuseMainnet, readSafe } = require("./setup-access-manager.js");

const BASE_SEPOLIA_CHAIN_ID = 84532;
/** Safe 1.4.1 on Base Sepolia: the owner Safe's singleton, and the Safe app's defaults. */
const SAFE_L2_SINGLETON = "0x29fcB43b46531BcA003ddC8FCB67FFE91900C762";
const FALLBACK_HANDLER = "0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99";
const FALLBACK_HANDLER_SLOT = ethers.utils.id("fallback_manager.handler.address");

const list = (s) => (s || "").split(",").map((a) => a.trim()).filter(Boolean).map((a) => ethers.utils.getAddress(a));
const same = (a, b) => a.toLowerCase() === b.toLowerCase();
const slotAddress = async (address, slot) => ethers.utils.getAddress("0x" + (await ethers.provider.getStorageAt(address, slot)).slice(26));

async function main() {
  const cfg = networkConfig();
  const chainId = Number((await ethers.provider.getNetwork()).chainId);
  refuseMainnet({ name: cfg.name, chainId });
  if (chainId !== BASE_SEPOLIA_CHAIN_ID) throw new Error(`Base Sepolia only; this RPC serves chain ${chainId}`);

  const owners = list(process.env.GUARDIAN_OWNERS);
  const threshold = Number(process.env.GUARDIAN_THRESHOLD || 1);
  const saltNonce = process.env.SALT_NONCE || "492";
  if (!owners.length) throw new Error("GUARDIAN_OWNERS is required");
  if (new Set(owners.map((o) => o.toLowerCase())).size !== owners.length) throw new Error("GUARDIAN_OWNERS repeats an address");
  if (!(threshold >= 1 && threshold <= owners.length)) throw new Error(`GUARDIAN_THRESHOLD ${threshold} must be 1..${owners.length}`);
  const ownerSafe = await readSafe(process.env.SAFE_ADDRESS, "SAFE_ADDRESS (owner Safe)");
  const excluded = [...ownerSafe.owners, ...list(process.env.OWNER_SIGNERS)];
  const shared = owners.filter((o) => excluded.some((x) => same(x, o)));
  if (shared.length) throw new Error(`Guardian signer(s) ${shared.join(", ")} also sign, or will sign, for the owner Safe: one stolen key would defeat both`);
  for (const o of owners) if ((await ethers.provider.getCode(o)) !== "0x") console.log(`  note: ${o} has code (a smart account or a delegated EOA)`);

  const Safe = require("@safe-global/protocol-kit").default;
  const predictedSafe = { safeAccountConfig: { owners, threshold }, safeDeploymentConfig: { saltNonce, safeVersion: "1.4.1" } };
  const kit = await Safe.init({ provider: process.env[cfg.rpcEnv], predictedSafe });
  const address = ethers.utils.getAddress(await kit.getAddress());
  const deployed = (await ethers.provider.getCode(address)) !== "0x";
  const [payer] = await ethers.getSigners();

  console.log("==========================================================");
  console.log("  SCRUM-492 — guardian Safe (CertiK DOE-01, DOE-14)");
  console.log("==========================================================");
  console.log(`  Network:   ${cfg.name} (chainId ${chainId})`);
  console.log(`  Signers:   ${owners.join(", ")}, threshold ${threshold}`);
  console.log(`  Excluded:  owner Safe signers ${excluded.join(", ")}`);
  console.log(`  Address:   ${address} (Safe 1.4.1, salt nonce ${saltNonce})${deployed ? " — ALREADY DEPLOYED" : ""}`);
  console.log(`  Payer:     ${payer.address}, ${ethers.utils.formatEther(await payer.getBalance())} ETH`);
  console.log("==========================================================");

  let txHash = null;
  let block = null;
  if (!deployed) {
    if (process.env.DRY_RUN === "true") {
      console.log("DRY_RUN — nothing sent.");
      return;
    }
    const tx = await kit.createSafeDeploymentTransaction();
    const receipt = await (await payer.sendTransaction({ to: tx.to, data: tx.data, value: tx.value })).wait(2);
    txHash = receipt.transactionHash;
    block = receipt.blockNumber;
    console.log(`  Deployed in ${txHash} (block ${block})`);
  }

  const safe = await readSafe(address, "guardian Safe");
  const singleton = await slotAddress(address, 0);
  const fallbackHandler = await slotAddress(address, FALLBACK_HANDLER_SLOT);
  const problems = [];
  if (!same(singleton, SAFE_L2_SINGLETON)) problems.push(`singleton ${singleton}, expected SafeL2 1.4.1 ${SAFE_L2_SINGLETON}`);
  if (!same(fallbackHandler, FALLBACK_HANDLER)) problems.push(`fallback handler ${fallbackHandler}, expected ${FALLBACK_HANDLER}`);
  if (safe.version !== "1.4.1") problems.push(`VERSION ${safe.version}`);
  if (safe.threshold !== threshold) problems.push(`threshold ${safe.threshold}`);
  const sortedA = [...safe.owners].map((o) => o.toLowerCase()).sort();
  const sortedB = [...owners].map((o) => o.toLowerCase()).sort();
  if (JSON.stringify(sortedA) !== JSON.stringify(sortedB)) problems.push(`owners ${safe.owners.join(", ")}`);
  if (problems.length) throw new Error(`The guardian Safe is not what was asked:\n    - ${problems.join("\n    - ")}`);
  console.log(`  ✔ Safe ${safe.version} on the SafeL2 singleton, fallback handler set, ${safe.threshold}-of-${safe.owners.length}: ${safe.owners.join(", ")}`);

  if (txHash) {
    const file = path.join(hre.config.paths.root, "deployments", cfg.name, `scrum492-guardian-safe-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
    writeRecord(file, { ticket: "SCRUM-492", findings: ["DOE-01", "DOE-14"], network: cfg.name, chainId, guardianSafe: address, owners: safe.owners, threshold, saltNonce, singleton, fallbackHandler, version: safe.version, txHash, block, excludedSigners: excluded, git: gitProvenance() });
    console.log(`  Record: ${path.relative(hre.config.paths.root, file)}`);
  }
  console.log(`  Safe app: https://app.safe.global/home?safe=basesep:${address}`);
  console.log(`  Next: GUARDIAN_SAFE=${address} DRY_RUN=true npm run governance:setup:baseSepolia`);
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(`\n❌ ${e.message}`);
    process.exit(1);
  });
