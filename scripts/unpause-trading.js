// One-off: unpause trading. unpauseTrading lives on SettlementAdminFacet (ISettlementAdmin) and is
// owner-only. scripts/lib/owner-call.js sends it the way the Diamond's owner takes it: on Base Sepolia
// the owner is the AccessManager (SCRUM-492), where the owner Safe unpauses at once through
// manager.execute (the guardian Safe may only pause). A Safe owner gets one Safe transaction; a local
// owner account, a plain one.
//
//   npx hardhat run scripts/unpause-trading.js --network baseSepolia
//   (PRIVATE_KEY: a signer of the owner Safe; SAFE_ADDRESS overrides the Safe; DRY_RUN=true sends nothing)

const hre = require("hardhat");
const { ownerCall } = require("./lib/owner-call");

const DIAMOND = process.env.DIAMOND_ADDRESS || "0x2f03d47520fb8bc8aDAab392BF280D99De7cAe3f";

async function main() {
  const network = await hre.ethers.provider.getNetwork();
  const [signer] = await hre.ethers.getSigners();

  console.log("==========================================================");
  console.log("  Unpause trading");
  console.log("==========================================================");
  console.log(`  Network:      ${hre.network.name} (chainId ${network.chainId})`);
  console.log(`  Signer:       ${signer.address}`);
  console.log(`  Diamond:      ${DIAMOND}  (owner ${await (await hre.ethers.getContractAt("OwnershipFacet", DIAMOND)).owner()})`);
  console.log("==========================================================\n");

  const sa = await hre.ethers.getContractAt("ISettlementAdmin", DIAMOND);
  const before = await sa.isTradingPaused();
  console.log(`  Pre-check  isTradingPaused() = ${before}`);
  if (!before) {
    console.log("  Trading is already unpaused — nothing to do.");
    return;
  }

  const r = await ownerCall({ diamond: DIAMOND, fn: "unpauseTrading", args: [] });
  console.log(`\n  ${r.status} through ${r.route}${r.txHash ? `: ${r.txHash}` : ""}`);
  console.log(`  Note: post-check intentionally omitted — RPC propagation lag often returns`);
  console.log(`        stale state immediately after exec. Verify on chain via curl / Basescan.`);
}

main().then(() => process.exit(0)).catch((e) => { console.error("❌", e); process.exit(1); });
