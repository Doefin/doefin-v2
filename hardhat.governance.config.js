/**
 * SCRUM-492 (CertiK DOE-01, DOE-14) — the build of the governance contract, OpenZeppelin's AccessManager
 * 5.3.0, unmodified. It has its own sources, artifacts and cache so that it never joins the Diamond's
 * build: adding AccessManager's sources to that build changes the bytes the compiler emits for
 * SettlementFacet (viaIR output depends on the whole set of sources), and every facet deployed must
 * stay reproducible from contracts/ alone.
 *
 *   compile:  npx hardhat --config hardhat.governance.config.js compile
 *   verify:   npx hardhat --config hardhat.governance.config.js verify --network baseSepolia <manager> <initialAdmin>
 *
 * Networks and the explorer settings are the main config's.
 */
const main = require("./hardhat.config.js");

module.exports = {
  solidity: {
    version: "0.8.20",
    settings: { optimizer: { enabled: true, runs: 200 } },
  },
  networks: main.networks,
  etherscan: main.etherscan,
  // hardhat-verify's Sourcify path calls an API version Sourcify has removed (CR-HARDHAT-VERIFY).
  sourcify: { enabled: false },
  paths: {
    sources: "./governance/contracts",
    artifacts: "./governance/artifacts",
    cache: "./governance/cache",
  },
};
