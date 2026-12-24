const { ethers } = require("hardhat");

async function main() {
    console.log("🔄 Minting position tokens using existing condition...");

    const [deployer] = await ethers.getSigners();
    console.log("📝 Operating with account:", deployer.address);

    // Configuration
    const DIAMOND_ADDRESS = process.env.DIAMOND_ADDRESS || "YOUR_DIAMOND_ADDRESS_HERE";
    const MOCK_TOKEN_ADDRESS = process.env.MOCK_TOKEN_ADDRESS || "YOUR_MUSDC_ADDRESS_HERE";
    const CONDITION_ID = process.env.CONDITION_ID || "YOUR_CONDITION_ID_HERE";

    if (DIAMOND_ADDRESS === "YOUR_DIAMOND_ADDRESS_HERE") {
        throw new Error("❌ Please set DIAMOND_ADDRESS environment variable");
    }
    if (MOCK_TOKEN_ADDRESS === "YOUR_MUSDC_ADDRESS_HERE") {
        throw new Error("❌ Please set MOCK_TOKEN_ADDRESS environment variable");
    }
    if (CONDITION_ID === "YOUR_CONDITION_ID_HERE") {
        throw new Error("❌ Please set CONDITION_ID environment variable");
    }

    console.log("💎 Diamond Address:", DIAMOND_ADDRESS);
    console.log("🪙 mUSDC Address:", MOCK_TOKEN_ADDRESS);
    console.log("🎯 Condition ID:", CONDITION_ID);

    // Get contract instances
    const conditionalFacet = await ethers.getContractAt("ConditionalTokensFacet", DIAMOND_ADDRESS);
    const erc1155 = await ethers.getContractAt("ERC1155Facet", DIAMOND_ADDRESS);
    const mockToken = await ethers.getContractAt("MockERC20", MOCK_TOKEN_ADDRESS);
    const conditionManager = await ethers.getContractAt("ConditionManagerFacet", DIAMOND_ADDRESS);

    // Check if condition exists
    console.log("\n1️⃣ Checking condition status...");
    try {
        const condition = await conditionManager.getCondition(CONDITION_ID);
        console.log("📊 Condition details:", {
            oracle: condition.oracle,
            questionId: condition.questionId,
            outcomeSlotCount: condition.outcomeSlotCount,
            active: condition.active
        });

        if (!condition.active) {
            throw new Error("❌ Condition is not active. Cannot split position.");
        }
        
        console.log("✅ Condition is active and ready for splitting");
    } catch (error) {
        console.log("❌ Error checking condition:", error.message);
        throw new Error("❌ Invalid condition. Please check CONDITION_ID in your .env file");
    }

    // Mint and approve collateral
    console.log("\n2️⃣ Minting and approving collateral...");
    const splitAmount = ethers.utils.parseUnits("5000", 6); // 5,000 USDC

    await mockToken.mint(deployer.address, splitAmount);
    console.log("✅ Minted", ethers.utils.formatUnits(splitAmount, 6), "mUSDC");

    await mockToken.approve(DIAMOND_ADDRESS, splitAmount);
    console.log("✅ Approved diamond to spend tokens");

    // Check current balances
    const balance = await mockToken.balanceOf(deployer.address);
    const allowance = await mockToken.allowance(deployer.address, DIAMOND_ADDRESS);
    console.log(`📊 Balance: ${ethers.utils.formatUnits(balance, 6)} mUSDC`);
    console.log(`📊 Allowance: ${ethers.utils.formatUnits(allowance, 6)} mUSDC`);

    // Split position to create YES/NO tokens
    console.log("\n3️⃣ Splitting position to create YES/NO tokens...");
    
    try {
        const splitTx = await conditionalFacet.connect(deployer).splitPosition(
            MOCK_TOKEN_ADDRESS,
            ethers.constants.HashZero, // Parent collectionId
            CONDITION_ID,
            [1, 2], // partition: index sets for outcome 0 (NO) and outcome 1 (YES); 0 reverts InvalidIndexSet
            splitAmount,
            { gasLimit: 800000 } // Increased gas limit
        );
        const splitReceipt = await splitTx.wait();
        console.log("✅ Position split successful");
        
        // Position ids come from the Diamond: a collection id is a point on alt_bn128 (as in Gnosis
        // CTF), not a plain keccak of (conditionId, indexSet).
        const positionIdOf = async (indexSet) => conditionalFacet.getPositionId(
            MOCK_TOKEN_ADDRESS,
            await conditionalFacet.getCollectionId(ethers.constants.HashZero, CONDITION_ID, indexSet)
        );
        const positionIdNO = await positionIdOf(1); // indexSet 1 = outcome 0
        const positionIdYES = await positionIdOf(2); // indexSet 2 = outcome 1

        console.log("📍 Calculated position IDs:");
        console.log("  - NO Position ID:", positionIdNO.toString());
        console.log("  - YES Position ID:", positionIdYES.toString());

        // Verify balances
        console.log("\n4️⃣ Verifying token balances...");
        const yesBalance = await erc1155.balanceOf(deployer.address, positionIdYES);
        const noBalance = await erc1155.balanceOf(deployer.address, positionIdNO);
        
        console.log(`📊 YES tokens: ${ethers.utils.formatUnits(yesBalance, 6)}`);
        console.log(`📊 NO tokens: ${ethers.utils.formatUnits(noBalance, 6)}`);

        if (yesBalance.gt(0) && noBalance.gt(0)) {
            console.log("✅ Position tokens successfully created!");
            
            console.log("\n🔧 Update your .env file with these position IDs:");
            console.log(`POSITION_ID_0="${positionIdNO.toString()}"`);
            console.log(`POSITION_ID_1="${positionIdYES.toString()}"`);
            
            console.log("\n💡 Next steps:");
            console.log("1. Update your .env file with the position IDs above");
            console.log("2. Approve the Diamond for the position tokens: scripts/admin-scripts/7-approve-conditional-tokens.js");
            console.log("3. Orders are signed off-chain and sent to the orderbook; the operator settles them with matchOrders");
        } else {
            throw new Error("❌ Position token split failed - zero balances detected");
        }

    } catch (error) {
        console.error("❌ Split failed:", error.message);
        
        // Try to provide helpful debugging info
        console.log("\n🔍 Debugging information:");
        console.log("- Check that the condition is properly created and active");
        console.log("- Verify mUSDC is registered as collateral");
        console.log("- Ensure sufficient gas limit");
        console.log("- The CONDITION_ID might be invalid or from a different network");
        
        throw error;
    }
}

main()
    .then(() => process.exit(0))
    .catch((error) => {
        console.error(error);
        process.exit(1);
    });