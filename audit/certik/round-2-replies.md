# CertiK round 2 — dashboard replies (preliminary report of 9 December 2026)

One reply per finding, to paste into the CertiK dashboard, with the status to select there.

The report has 25 findings. Fifteen are the round-1 findings word for word (DOE-02 to 07, 09 to 13,
15, 19, 21 and 22) and show as Pending again. Their replies below are shortened from the round-1
text in [round-1-replies.md](round-1-replies.md), with the same fixes, commits and tests. The ten
new findings (DOE-01, 14, 16, 17, 18, 23, 24, 25, 26 and 27) have new replies. All replies are in
the report's order.

Before pasting:

- DOE-01 and DOE-14: select **Partially Resolved** while only Base Sepolia runs the governance
  setup; once Base mainnet does, update the reply with its addresses and select **Mitigated**.

## General note — Remediation summary (round 2)

Status to select: **No status: overall comment**

```text
Remediation for the Doefin findings (preliminary report of 9 December 2026).

Code: https://github.com/Doefin/doefin-v2, branch dev. The fifteen findings carried over from the 4 December report are fixed in PR #42 (merge commit af10a85fcb94a93db4dba2a6064e7bfb7e40a76f), the ten new ones in PR #44 (merge commit 2b211aa6ce246cef09fe1a4f869e6120f0f8b8e4).

Tests: each code fix has a regression test, named in its reply. The full Hardhat suite passes (1,134 tests).

Live on Base Sepolia, Diamond 0x2f03d47520fb8bc8aDAab392BF280D99De7cAe3f: round-1 fixes since block 72905034 (tx 0xb90329f4fe11bcbd8cbc8d0bb241c50e2f588098aa0c61670f8f1fe168fb3ffd), round-2 fixes since block 75627821 (tx 0x02def7357bb017e3275827bb983ae67035a079f0823b501f90480a9b343c59bd). Since block 75653588 the Diamond is owned by an AccessManager behind a 2-of-3 Safe (DOE-01, DOE-14). Base mainnet is not upgraded yet.
```

## DOE-01 (Centralization) — Centralization risks

Status to select: **Partially Resolved** while only Base Sepolia runs it; **Mitigated** once Base mainnet does

```text
The owner key can no longer act alone, or at once.

1. Delay. The Diamond's owner is an unmodified OpenZeppelin AccessManager 5.3.0, 0xC45ab87c4D3A2630Aa11f956C38F6ca29aE5E257. The Diamond's code is unchanged. A delayed call must first be scheduled, which emits OperationScheduled with its full calldata, and can run only after the delay: 7 days on Base mainnet, 3 hours on Base Sepolia for testing.
   Delayed: diamondCut, transferOwnership, setOperator, addMarketMaker, addCollateralToken, setFeeReceiver, setResolutionFeeBps, setMaxFeeRate, setMaxOracleStaleness, setTokenSymbol, createCondition, prepareCondition, voidCondition, initializeBlockHeaderOracle, recordPeriodStart, collectPositionFees (nested path), and every change to the manager's own settings.
   Immediate: pauseTrading, unpauseTrading, cancelCondition, removeMarketMaker, removeCollateralToken and withdrawFees. Each only stops something, or pays accrued fees to the fee receiver.
   A function the plan does not name needs the manager's admin role, which also waits the delay. A test fails if a facet has an owner-only function the plan misses.
2. Guardian. A separate 1-of-2 Safe, 0x6440ed7c60dCC7cc4C17B067BfAea5573d46504e, with no signer in common with the owner Safe, can pause trading and cancel pending calls, and nothing else. It cannot cancel its own removal.
3. Multisig. The owner Safe 0x01249C1cCb65d67f6490D6FC45ee0592d5c3cC37 is now 2-of-3 (it was 1-of-1), tx 0x943aa83545d87c1975eeac1d2bd9a502a08e7f227608a7800cc0f2707442dde1. The manager's deployer renounced its role.

Live on Base Sepolia since block 75653588 (handover tx 0xbab2d189efa62dcffd85f4c5a7fb94192ebbb482ba5360f0b702b3510a479973). A test upgrade went through it on 24 December: scheduled in tx 0x9b151a026f149ef4d6b160912a985efee9c261eed985605133d74ec26eef81ac and executed after the delay in tx 0xe1d70dc4c941f766dda5c10b1127d76b5212226e46ee23f02f770815ece9cab8, each signed by two of the three owners. Base mainnet moves to the same setup after its pending upgrades. Pending calls will be shown in the Doefin app during their delay.

Tests: test/audit/DOE-01-14-governance-delay.test.js

The operator key (matchOrders, fillOrder) stays a hot key by design: it settles only orders users signed, at their prices, with fees capped on-chain by maxFeeRateBps.
```

## DOE-14 (Centralization) — Centralized control of contract upgrade

Status to select: **Partially Resolved** while only Base Sepolia runs it; **Mitigated** once Base mainnet does

```text
diamondCut waits the 7-day delay described in our DOE-01 reply. Only the 2-of-3 owner Safe 0x01249C1cCb65d67f6490D6FC45ee0592d5c3cC37 can schedule an upgrade, through the AccessManager 0xC45ab87c4D3A2630Aa11f956C38F6ca29aE5E257. OperationScheduled publishes the whole cut (facets, selectors, init call) when it is scheduled, so users can review it, and exit, before it can run. The guardian Safe 0x6440ed7c60dCC7cc4C17B067BfAea5573d46504e can cancel a pending upgrade but cannot upgrade. transferOwnership and changes to the manager's settings wait the same delay.

Live on Base Sepolia (3-hour delay) since block 75653588. A test upgrade used it on 24 December: scheduled in tx 0x9b151a026f149ef4d6b160912a985efee9c261eed985605133d74ec26eef81ac, executed after the delay in tx 0xe1d70dc4c941f766dda5c10b1127d76b5212226e46ee23f02f770815ece9cab8. Base mainnet follows after its pending upgrades.
```

## DOE-02 (Medium) — Missing retarget history allows a noncanonical target at the first difficulty boundary

Status to select: **Resolved**

```text
Resolved as recommended.

At every difficulty boundary the oracle now requires Bitcoin's exact retarget (_verifyDifficulty), with no fallback to the factor-of-four bounds. If the closing period's first-block timestamp is not recorded, the header reverts BlockHeaderOracle_PeriodStartMissing(height). The owner records that block once with the new write-once recordPeriodStart(header), which checks the height, the period's nBits and proof of work. The header does not commit to its height, so the owner checks its hash against independent sources first (docs/DEPLOYMENT.md).

Commits:
https://github.com/Doefin/doefin-v2/commit/3adbe648a3c4d675513f893a0410bc50a995b9c6
https://github.com/Doefin/doefin-v2/commit/6e06fe46e7eb5ddddd68635ce2314813a511ac6c (deployment guide)

Tests: test/audit/DOE-02-missing-period-start.test.js

Live on Base Sepolia since block 72905034, upgrade tx 0xb90329f4fe11bcbd8cbc8d0bb241c50e2f588098aa0c61670f8f1fe168fb3ffd.
```

## DOE-03 (Medium) — Integer difficulty truncation leads to incorrect threshold market payouts

Status to select: **Resolved**

```text
Resolved as recommended.

BlockHeaderUtils.exceedsDifficulty compares quotient and remainder, so a fractional difficulty above the threshold resolves Yes; a zero target reverts BlockHeaderOracle_InvalidTargetNBits. DifficultyThreshold resolution uses it. DifficultyRange keeps the integer difficulty on purpose: its buckets have integer bounds, so the exact difficulty falls in a bucket exactly when its integer part does.

Commit: https://github.com/Doefin/doefin-v2/commit/c4523abb005db52e8cdeef482428d54790bd579b

Tests: test/audit/DOE-03-difficulty-truncation.test.js

Live on Base Sepolia since block 72905034, upgrade tx 0xb90329f4fe11bcbd8cbc8d0bb241c50e2f588098aa0c61670f8f1fe168fb3ffd.
```

## DOE-13 (Medium) — Trading cutoff for oracle-resolved markets

Status to select: **Resolved**

```text
Resolved, enforced on-chain as recommended.

The cutoff for difficulty markets is the last block of the period before the target's period (target - target % 2016 - 1), whose header fixes the target's difficulty; for MiningDuration it is the window's end block. It is stored per condition at creation and readable through getTradingCutoffBlock(conditionId).

SettlementFacet._validateOrder, shared by matchOrders and fillOrder, reverts TradingCutoffReached(conditionId, cutoffBlock) once the oracle reaches the cutoff, whenever the orders were matched off-chain. Split, merge and redeem stay open. The operator stops matching 3 blocks before the deciding block, so the on-chain check is a backstop. A condition without a question record (external resolver, or created before the upgrade) has no cutoff.

Commits:
https://github.com/Doefin/doefin-v2/commit/c9fbc68b0583ac04ebd742ebea3e96937996790b
https://github.com/Doefin/doefin-v2/commit/039170f26e5d43fec7831b418ca82517c612630a (storage-location annotation)

Tests: test/audit/DOE-13-trading-cutoff.test.js

Live on Base Sepolia since block 72905034, upgrade tx 0xb90329f4fe11bcbd8cbc8d0bb241c50e2f588098aa0c61670f8f1fe168fb3ffd.
```

## DOE-23 (Medium) — Miners control the end header timestamp and select the winning mining duration bucket

Status to select: **Resolved**

```text
Resolved as recommended: MiningDuration market creation is disabled.

createConditionWithMetadata reverts OracleAdapter_QuestionTypeDisabled for MiningDuration, as it already did for BlockCount. The resolution code is unchanged, so a MiningDuration question created earlier resolves as before; the upgrade checked the queues above the oracle's tip and found none open on Base Sepolia. This also removes the MiningDuration part of DOE-27.

Commit: https://github.com/Doefin/doefin-v2/commit/0e44c1af8f9c16951021964ea5a41109b9e37f9c

Tests: test/audit/DOE-23-mining-duration-disabled.test.js (it also reproduces the attack on a market created before the change)

Live on Base Sepolia since block 75627821, upgrade tx 0x02def7357bb017e3275827bb983ae67035a079f0823b501f90480a9b343c59bd.
```

## DOE-04 (Low) — prepareCondition bypasses the managed lifecycle

Status to select: **Resolved**

```text
Resolved as recommended.

ConditionalTokensFacet.prepareCondition now writes the same managed condition record as createCondition, with an empty metadata URI, and emits ConditionCreated. Such a condition can be traded, cancelled and voided like any other.

Commit: https://github.com/Doefin/doefin-v2/commit/76e97f9f48105189d4e548c1b92ea953534612d6

Tests: test/audit/DOE-04-prepare-condition-lifecycle.test.js

Live on Base Sepolia since block 72905034, upgrade tx 0xb90329f4fe11bcbd8cbc8d0bb241c50e2f588098aa0c61670f8f1fe168fb3ffd.
```

## DOE-05 (Low) — Missing pre-seed timestamps weaken median-time-past checks during early reorgs

Status to select: **Resolved**

```text
Resolved, more narrowly than recommended.

_medianTimePast now reads all 11 ancestor timestamps and reverts BlockHeaderOracle_MissingAncestorTimestamp(height) if one is missing, so a missing timestamp can no longer enter the median as zero. We did not store the ten pre-seed timestamps: a reorg that replaces one of the first 11 seeded blocks is refused rather than verified. docs/DEPLOYMENT.md says to seed 17 headers ending at least 6 blocks below Bitcoin's tip, which leaves room for a 6-block reorg after seeding. Neither deployed oracle is still in that window.

Commits:
https://github.com/Doefin/doefin-v2/commit/2c2bf0068b524256f9226eb4460da6dacf53aefc
https://github.com/Doefin/doefin-v2/commit/263a85c1434a00057d51e79c35d2915500097d6d (test checks the exact error)
https://github.com/Doefin/doefin-v2/commit/ce79d832a2c81b9fb7faccfb75d7206a77b86726 (oracle fuzz harness models the seed window)

Tests: test/audit/DOE-05-pre-seed-median.test.js

Live on Base Sepolia since block 72905034, upgrade tx 0xb90329f4fe11bcbd8cbc8d0bb241c50e2f588098aa0c61670f8f1fe168fb3ffd.
```

## DOE-06 (Low) — Nested redemptions and full-set merges do not accrue the resolved condition’s fee

Status to select: **Resolved**

```text
Resolved: the resolution fee now applies whenever a resolved condition's positions are converted, including into a parent position.

Nested redeemPositions and full-set mergePositions take the condition's snapshotted fee at conversion, and PayoutRedeemedToParentPosition reports the net amount. One difference from the recommendation: the fee is booked in units of the parent position (accruedPositionFees[parentPositionId], event PositionFeeAccrued), not in collateral. The parent can still lose, so booking collateral could break balanceOf(Diamond) >= outstanding pairs + accruedFees.

After the parent resolves, collectPositionFees converts the claim: into accruedFees for a root parent (anyone may call it), or to the next parent for a nested one (owner only, because a caller could reach the fee position through a made-up parent and erase the claim).

Commits:
https://github.com/Doefin/doefin-v2/commit/168020da26945a2a5d61e5770e60bbda8a59d69b
https://github.com/Doefin/doefin-v2/commit/f5b78b1e302a8a4e4867efdfe7d51f348b37ff5f (owner-only nested collection)

Tests: test/audit/DOE-06-nested-resolution-fee.test.js

Live on Base Sepolia since block 72905034, upgrade tx 0xb90329f4fe11bcbd8cbc8d0bb241c50e2f588098aa0c61670f8f1fe168fb3ffd.
```

## DOE-07 (Low) — EOAs can delegate order signing through the smart-wallet signature path

Status to select: **Resolved**

```text
Resolved as recommended.

registerOrderSigner reverts SignerRegistrationRequiresContract when a caller without code enables a signer; revoking stays open to anyone. Type-1 verification refuses a maker without code (InvalidOrderSignature), which also voids any registration an EOA made before the fix.

Commit: https://github.com/Doefin/doefin-v2/commit/3537f2d970030342567a937f5d514f1ee21cdba3

Tests: test/audit/DOE-07-eoa-signer-delegation.test.js

Live on Base Sepolia since block 72905034, upgrade tx 0xb90329f4fe11bcbd8cbc8d0bb241c50e2f588098aa0c61670f8f1fe168fb3ffd.
```

## DOE-15 (Low) — Unconditional binary complement lookup in getPositionInfo() reverts

Status to select: **Resolved**

```text
Resolved as recommended.

getPositionInfo now uses LibPositionRegistry.tryGetComplement and returns complementId 0 for a market with three or more outcomes. getComplement still reverts there, for callers that need a binary market.

Commit: https://github.com/Doefin/doefin-v2/commit/d3e68abc223055d6f825b0e451d44665f8460132

Tests: test/audit/DOE-15-position-info-multi-outcome.test.js

Live on Base Sepolia since block 72905034, upgrade tx 0xb90329f4fe11bcbd8cbc8d0bb241c50e2f588098aa0c61670f8f1fe168fb3ffd.
```

## DOE-25 (Low) — Unsupported ERC1155 receipt potentially locks third-party tokens

Status to select: **Resolved**

```text
Resolved as recommended.

ERC1155ReceiverFacet is deleted. The upgrade removed its two selectors (0xf23a6e61, 0xbc197c81) from the live Diamond, and its initializer cleared the IERC1155TokenReceiver flag (0x4e2312e0); new Diamonds no longer set it. A safe transfer of an outside ERC-1155 token to the Diamond now reverts. Doefin's own transfers to the Diamond skip the receiver check (LibERC1155), so merges and Mint settlement are unaffected.

Commit: https://github.com/Doefin/doefin-v2/commit/4eb0040d6c372702d7500ed80a8552a454f9ebfe

Tests: test/audit/DOE-25-erc1155-receiver-removed.test.js, test/audit/CTF-008-*.test.js

Live on Base Sepolia since block 75627821, upgrade tx 0x02def7357bb017e3275827bb983ae67035a079f0823b501f90480a9b343c59bd.
```

## DOE-26 (Low) — External oracle can resolve a legacy condition during an in-flight settlement

Status to select: **Resolved**

```text
Resolved, with both recommended measures.

1. reportPayouts takes the shared reentrancy lock, so a call from a settlement callback reverts ReentrantCall.
2. After their transfers, matchOrders and fillOrder check again that the market is still active, unresolved and before its cutoff (_enforceMarketOpen). This also covers two paths the lock does not: a callback that submits the header reaching the cutoff (TradingCutoffReached), and a market-maker contract that cancels its own market (ConditionNotActive).

Commit: https://github.com/Doefin/doefin-v2/commit/f6332bfa17454ac90be3ff2e423b98efa1ad6cc8

Tests: test/audit/DOE-26-resolution-during-settlement.test.js (its six attack tests succeed against the code before the fix)

Live on Base Sepolia since block 75627821, upgrade tx 0x02def7357bb017e3275827bb983ae67035a079f0823b501f90480a9b343c59bd.
```

## DOE-27 (Low) — Timestamp-only oracle freshness check allows creation of conditions whose answers are already known

Status to select: **Resolved**

```text
Resolved as recommended: creation now requires a height lag margin.

createConditionWithMetadata passes CREATION_LAG_MARGIN_BLOCKS = 36 to enforceDifficultyUndecided, so the deciding period must start more than 36 blocks after the oracle's tip. The same upgrade lowered maxOracleStaleness from 10800 to 3600 seconds. With the tip at most an hour old, Bitcoin has mined about 6 blocks since; 37 or more has a probability of about 1e-17 (Poisson), or about 6e-5 if a miner stamps the tip two hours ahead and the oracle stalls. The limit gates market creation only. The MiningDuration case no longer applies (DOE-23).

Commit: https://github.com/Doefin/doefin-v2/commit/e8a19e036b58638db46307ca2ecd64dbd52abedc

Tests: test/audit/DOE-27-oracle-lag-margin.test.js, test/audit/ORC-006-decided-market-creation.test.js

Live on Base Sepolia since block 75627821, upgrade tx 0x02def7357bb017e3275827bb983ae67035a079f0823b501f90480a9b343c59bd.
```

## DOE-09 (Info) — Voiding a condition leaves its question queued

Status to select: **Resolved**

```text
Resolved as recommended.

voidCondition now removes the question from its settlement-block queue (LibOracleAdapter.removeVoidedQuestion), which frees its place among the 25 per block, and counts it as resolved. A question created before question records existed cannot be located and is skipped at settlement, as before.

Commit: https://github.com/Doefin/doefin-v2/commit/a461d2c6b159077d9a67312a707132833a275f96

Tests: test/audit/DOE-09-void-dequeues-question.test.js

Live on Base Sepolia since block 72905034, upgrade tx 0xb90329f4fe11bcbd8cbc8d0bb241c50e2f588098aa0c61670f8f1fe168fb3ffd.
```

## DOE-10 (Info) — The closest timestamp query performs an exact lookup

Status to select: **Resolved**

```text
Resolved by documentation, the recommendation's second option.

getTimestampBlock keeps its exact lookup. Its NatSpec now says it returns the height of the recorded header with exactly that timestamp, or 0. It is an external view that no contract code calls.

Commit: https://github.com/Doefin/doefin-v2/commit/63f4fb29d9aa65c482fcb470f85e20998b7a59fa
```

## DOE-11 (Info) — Incorrect code comments

Status to select: **Resolved**

```text
Resolved: the comment on the small-exponent branch of BlockHeaderUtils.calculateDifficultyTarget now says it shifts right, dividing by the power of two.

Commit: https://github.com/Doefin/doefin-v2/commit/760ae015419c0419b3339bd75e37028bc1586bbe
```

## DOE-12 (Info) — Complementary sell fees require a separate seller collateral allowance

Status to select: **Resolved**

```text
Resolved as recommended, in a change merged before this round.

In _settleComplementary the buyer pays the seller collateralAmount - sellerFee and sends both fees to the Diamond in one transferFrom, so a seller needs no collateral allowance. Every party pays and receives the same amounts as before.

Commits:
https://github.com/Doefin/doefin-v2/commit/1e3c7005dad0873fc9aea83fe6c99390f7e90130
https://github.com/Doefin/doefin-v2/commit/ef4649c743f6f7d543df4ce3e7cca7782702b976 (both fees in one transfer)

Tests: test/unit/SettlementFacet/SettlementFacet.market-orders-pricing.test.js (the two "a seller with no allowance" tests)

Live on Base Sepolia since block 72905034, upgrade tx 0xb90329f4fe11bcbd8cbc8d0bb241c50e2f588098aa0c61670f8f1fe168fb3ffd.
```

## DOE-16 (Informational) — Buy-fee treatment differs between operator fills and order matching

Status to select: **Resolved**

```text
Resolved: a buyer's fee is now added to the price on both routes.

As in matchOrders, a buyer pays price × fill plus its fee, and a seller receives price × fill less its fee. _executeOperatorFill now charges a buy that way: price × fill to the operator, the fee to the Diamond. The sell side is unchanged, and both sides still go through _validateFee. Our backend settles through matchOrders only.

Commit: https://github.com/Doefin/doefin-v2/commit/acf3e28cd2d86ba573e68699324a644018ff7488

Tests: test/audit/DOE-16-operator-fill-fee.test.js

Live on Base Sepolia since block 75627821, upgrade tx 0x02def7357bb017e3275827bb983ae67035a079f0823b501f90480a9b343c59bd.
```

## DOE-17 (Informational) — Market data interface omission

Status to select: **Resolved**

```text
Resolved as recommended.

DiamondInit registers type(IMarketData).interfaceId (0xacd3c055), and the upgrade's initializer set the same flag on the live Diamond. IOracleAdapter stays unregistered on purpose: two of its functions are not routed.

Commit: https://github.com/Doefin/doefin-v2/commit/cadab202e0c630c35a3506dddbc640465a25df93

Tests: test/audit/DOE-17-market-data-interface.test.js

Live on Base Sepolia since block 75627821, upgrade tx 0x02def7357bb017e3275827bb983ae67035a079f0823b501f90480a9b343c59bd.
```

## DOE-18 (Informational) — Resolved conditions can be marked cancelled

Status to select: **Resolved**

```text
Resolved as recommended.

cancelCondition reverts ConditionAlreadyResolved when the condition has a payout denominator, before the active check, so a resolved condition can no longer be marked cancelled. The upgrade does not rewrite earlier state: a condition resolved and then cancelled before block 75627821 keeps both flags. Cancelling before resolution is unchanged.

Commit: https://github.com/Doefin/doefin-v2/commit/5d2587ad9efb61eb2a2b7669eba1eda98cf92f0e

Tests: test/audit/DOE-18-cancel-resolved-condition.test.js

Live on Base Sepolia since block 75627821, upgrade tx 0x02def7357bb017e3275827bb983ae67035a079f0823b501f90480a9b343c59bd.
```

## DOE-19 (Info) — Deployment-chain clock mismatch affects Bitcoin header timestamp validation

Status to select: **Resolved**

```text
Resolved by documentation.

The two-hour future limit is measured against block.timestamp. On Base a block can be at most 1,800 seconds ahead of its L1 origin, so a header can be accepted at most 2 h 30 min ahead of L1 time, and still needs full proof of work, the required difficulty and the right parent. A lagging clock only delays valid headers (BlockHeaderOracle_TimestampTooNew); they can be submitted again. docs/ARCHITECTURE.md ("Clock assumption") records this and requires checking the drift before deploying on another chain.

Commit: https://github.com/Doefin/doefin-v2/commit/2ea9d931d72c40f1ef2cb85bfbeeb330421d0fa7
```

## DOE-21 (Discussion) — Fractional redemption payouts discard rounding remainders

Status to select: **Acknowledged (intended)**

```text
Confirmed: this is intended.

redeemPositions rounds each payout down, losing less than one raw unit per redeemed position (0.000001 USDC). Rounding down guarantees that the Diamond never pays out more than the collateral behind the positions. The redeemPositions NatSpec now says so.

Commit: https://github.com/Doefin/doefin-v2/commit/e07859b96d88660b2fb215bdfd685ad15c3898f1
```

## DOE-22 (Discussion) — Type-1 EIP-1271 verification is restricted to single 65-byte ECDSA signatures

Status to select: **Acknowledged (intended)**

```text
Confirmed: this is intended.

Type 1 means order.signer produces one 65-byte ECDSA signature that the maker contract authorises, through EIP-1271 isValidSignature or registerOrderSigner. A wallet with another scheme (several owners, passkeys) trades through a registered order signer with an ECDSA key. The trading Safes our app creates are 1-of-1. Owner administration does not depend on this path. The LibSignature NatSpec documents the format.

Commit: https://github.com/Doefin/doefin-v2/commit/8a924056b21e8e7043ac0a0b99c9ef1c120c16b6
```

## DOE-24 (Discussion) — Fee-free direct splits and ERC-1155 transfers can bypass operator-supplied trading fees

Status to select: **Acknowledged (intended)**

```text
Confirmed: the trading-fee policy is route-specific, by design.

Trading fees pay for the operator's matching service, so they apply only to matchOrders and fillOrder. splitPosition, mergePositions and ERC-1155 transfers stay fee-free, as in Gnosis CTF and on Polymarket. A split is always fully collateralised, so the sequence puts no funds at risk, and it is still recorded on-chain (PositionSplit, TransferSingle). The resolution fee (resolutionFeeBps, at most 5%) can be charged on redemption and on a full-set merge of a resolved condition however positions were acquired; it is 0 on Base Sepolia and Base mainnet today.

We will not add a split fee or restrict transfers. A split fee would also charge market makers for the inventory they quote, and limiting these operations to the operator would make every exit depend on it (DOE-01).
```
