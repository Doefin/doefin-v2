/* global ethers */
/**
 * SCRUM-492 (CertiK DOE-01) — add signers to the owner Safe and raise its threshold, in one Safe
 * transaction: both apply or neither does. It only adds; it never removes a signer or lowers the
 * threshold.
 *
 *   SAFE_ADDRESS=<owner Safe>  NEW_SIGNERS=0x...,0x...  NEW_THRESHOLD=2
 *   GUARDIAN_SAFE=<guardian>   defaults to the newest scrum492-access-manager record's; a signer of the
 *                              guardian Safe, new or already in the owner Safe, is refused
 *   DRY_RUN=true               prints the plan and sends nothing
 *
 * Run it after setup-access-manager.js: at a threshold of 1 the handover executes directly, above it
 * every Safe transaction needs the other signers in the Safe app.
 *
 *   npx hardhat run scripts/governance/set-owner-safe-signers.js --network baseSepolia
 */

const hre = require("hardhat");
const path = require("path");
const { proposeAndExecute } = require("../lib/safe-multisend");
const { networkConfig } = require("../upgrades/upgrade-scrum521-oracle-reorg-underflow.js");
const { gitProvenance, writeRecord } = require("../upgrades/upgrade-scrum559-market-orders.js");
const { refuseMainnet, readSafe } = require("./setup-access-manager.js");
const { latestSetupRecord } = require("./operation.js");

const BASE_SEPOLIA_CHAIN_ID = 84532;
const SAFE = new ethers.utils.Interface(["function addOwnerWithThreshold(address owner, uint256 threshold)"]);
const list = (s) => (s || "").split(",").map((a) => a.trim()).filter(Boolean).map((a) => ethers.utils.getAddress(a));
const has = (arr, a) => arr.some((x) => x.toLowerCase() === a.toLowerCase());

async function main() {
  const cfg = networkConfig();
  const chainId = Number((await ethers.provider.getNetwork()).chainId);
  refuseMainnet({ name: cfg.name, chainId });
  if (chainId !== BASE_SEPOLIA_CHAIN_ID) throw new Error(`Base Sepolia only; this RPC serves chain ${chainId}`);

  const safe = await readSafe(process.env.SAFE_ADDRESS, "SAFE_ADDRESS (owner Safe)");
  const signers = list(process.env.NEW_SIGNERS);
  const threshold = Number(process.env.NEW_THRESHOLD);
  if (!signers.length) throw new Error("NEW_SIGNERS is required");
  if (new Set(signers.map((s) => s.toLowerCase())).size !== signers.length) throw new Error("NEW_SIGNERS repeats an address");
  for (const s of signers) if (has(safe.owners, s)) throw new Error(`${s} already signs for the owner Safe`);
  const total = safe.owners.length + signers.length;
  if (!(threshold >= safe.threshold && threshold <= total)) throw new Error(`NEW_THRESHOLD ${threshold} must be ${safe.threshold}..${total}`);
  if (threshold < 2) throw new Error("NEW_THRESHOLD below 2 leaves one key in control");
  // The guardian check is not optional: a guardian key among the owner Safe's signers defeats the
  // separation (create-guardian-safe.js). Every signer the owner Safe will have is checked.
  const guardianAddress = process.env.GUARDIAN_SAFE || latestSetupRecord(path.join(hre.config.paths.root, "deployments", cfg.name))?.guardianSafe?.address;
  const guardian = await readSafe(guardianAddress, "GUARDIAN_SAFE (set it, or run setup-access-manager.js first)");
  const shared = [...safe.owners, ...signers].filter((s) => has(guardian.owners, s));
  if (shared.length) throw new Error(`${shared.join(", ")} also sign(s) for the guardian Safe ${guardian.address}: one stolen key would defeat both`);

  // Each call keeps the current threshold until the last, which sets the new one.
  const transactions = signers.map((s, i) => ({ to: safe.address, data: SAFE.encodeFunctionData("addOwnerWithThreshold", [s, i === signers.length - 1 ? threshold : safe.threshold]) }));
  console.log("==========================================================");
  console.log("  SCRUM-492 — owner Safe signers (CertiK DOE-01)");
  console.log("==========================================================");
  console.log(`  Safe:      ${safe.address}, now ${safe.threshold}-of-${safe.owners.length}: ${safe.owners.join(", ")}`);
  console.log(`  Add:       ${signers.join(", ")}`);
  console.log(`  Guardian:  ${guardian.address}, no signer in common`);
  console.log(`  After:     ${threshold}-of-${total}, in one Safe transaction`);
  console.log("==========================================================");
  if (process.env.DRY_RUN === "true") {
    console.log("DRY_RUN — nothing sent.");
    return;
  }

  const executed = await proposeAndExecute({
    safeAddress: safe.address,
    chainId,
    rpcUrl: process.env[cfg.rpcEnv],
    signerKey: process.env.PRIVATE_KEY,
    transactions,
    label: `SCRUM-492: owner Safe to ${threshold}-of-${total}`,
  });
  let after = await readSafe(safe.address, "owner Safe");
  for (let i = 0; i < 10 && after.threshold !== threshold; i++) {
    await new Promise((r) => setTimeout(r, 3000)); // RPC replicas lag behind the receipt
    after = await readSafe(safe.address, "owner Safe");
  }
  const expected = [...safe.owners, ...signers];
  const problems = [];
  if (after.threshold !== threshold) problems.push(`threshold ${after.threshold}, expected ${threshold}`);
  if (after.owners.length !== total || !expected.every((o) => has(after.owners, o))) problems.push(`owners ${after.owners.join(", ")}`);
  const file = path.join(hre.config.paths.root, "deployments", cfg.name, `scrum492-owner-safe-signers-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  writeRecord(file, { ticket: "SCRUM-492", findings: ["DOE-01"], network: cfg.name, chainId, safe: safe.address, before: { owners: safe.owners, threshold: safe.threshold }, after: { owners: after.owners, threshold: after.threshold }, safeTxHash: executed.safeTxHash, txHash: executed.executionTxHash, block: executed.blockNumber, git: gitProvenance(), postCheck: problems.length ? { passed: false, problems } : { passed: true } });
  if (problems.length) throw new Error(`Post-check FAILED:\n    - ${problems.join("\n    - ")}`);
  console.log(`  ✔ ${after.threshold}-of-${after.owners.length}: ${after.owners.join(", ")}`);
  console.log(`  Record: ${path.relative(hre.config.paths.root, file)}`);
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(`\n❌ ${e.message}`);
    process.exit(1);
  });
