// One-off: grant the market-maker role to MARKET_MAKER_ADDRESS.
// addMarketMaker is owner-only. scripts/lib/owner-call.js sends it the way the Diamond's owner takes
// it: on Base Sepolia the owner is the AccessManager (SCRUM-492), where addMarketMaker is delayed —
// the first run schedules it, a run after the delay executes it. A Safe owner gets one Safe
// transaction; a local owner account, a plain one.
//
//   MARKET_MAKER_ADDRESS=0x… npx hardhat run scripts/grant-market-maker.js --network baseSepolia
//   (PRIVATE_KEY: a signer of the owner Safe; SAFE_ADDRESS overrides the Safe; DRY_RUN=true sends nothing)

const hre = require("hardhat");
const { ownerCall, reportPending } = require("./lib/owner-call");

const DIAMOND = process.env.DIAMOND_ADDRESS || "0x2f03d47520fb8bc8aDAab392BF280D99De7cAe3f";
const MARKET_MAKER = process.env.MARKET_MAKER_ADDRESS;

async function main() {
  if (!MARKET_MAKER) throw new Error("MARKET_MAKER_ADDRESS not set");

  const network = await hre.ethers.provider.getNetwork();
  const [signer] = await hre.ethers.getSigners();
  const ac = await hre.ethers.getContractAt("AccessControlFacet", DIAMOND);

  console.log("==========================================================");
  console.log("  Grant market-maker");
  console.log("==========================================================");
  console.log(`  Network:      ${hre.network.name} (chainId ${network.chainId})`);
  console.log(`  Signer:       ${signer.address}`);
  console.log(`  Diamond:      ${DIAMOND}  (owner ${await (await hre.ethers.getContractAt("OwnershipFacet", DIAMOND)).owner()})`);
  console.log(`  Target MM:    ${MARKET_MAKER}`);
  console.log("==========================================================\n");

  const before = await ac.isMarketMaker(MARKET_MAKER);
  console.log(`  Pre-check  isMarketMaker(${MARKET_MAKER}) = ${before}`);
  if (before) {
    console.log("  Already a market maker — nothing to do.");
    return;
  }

  const r = await ownerCall({ diamond: DIAMOND, fn: "addMarketMaker", args: [MARKET_MAKER] });
  if (r.status !== "done") return reportPending([r]);

  const after = await ac.isMarketMaker(MARKET_MAKER);
  console.log(`\n  Post-check isMarketMaker(${MARKET_MAKER}) = ${after}`);
  if (!after) throw new Error("Grant failed — isMarketMaker still false (or the RPC lags: check Basescan)");
  console.log("\n  ✅ Market-maker role granted.");
}

main().then(() => process.exit(0)).catch((e) => { console.error("❌", e); process.exit(1); });
