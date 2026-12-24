# CertiK round 1 — dashboard replies (report of 4 December 2026)

One reply per finding, as pasted into the CertiK dashboard, with the status selected there.

## General note — Remediation summary (optional)

Status to select: **No status: overall comment**

```text
Remediation for the Doefin stepwise findings (report of 4 December 2026).

Code: https://github.com/Doefin/doefin-v2, branch dev. All fixes are merged in PR #42 (https://github.com/Doefin/doefin-v2/pull/42), merge commit af10a85fcb94a93db4dba2a6064e7bfb7e40a76f. DOE-12 was fixed earlier on the same branch. Each finding's reply lists its commits.

Tests: every code fix has a regression test in test/audit/DOE-<id>-*.test.js; the DOE-12 tests are in test/unit/SettlementFacet. The full Hardhat suite passes (1,078 tests).

Deployment: the fixes are live on Base Sepolia since block 72905034: Diamond 0x2f03d47520fb8bc8aDAab392BF280D99De7cAe3f, upgrade tx 0xb90329f4fe11bcbd8cbc8d0bb241c50e2f588098aa0c61670f8f1fe168fb3ffd. The new facet sources have been submitted to Basescan for verification. Base mainnet has not been upgraded yet.

The report has no DOE-01, 08, 14, 16, 17, 18 or 20. If any of those is still open on your side, please let us know.
```

## DOE-02 (Medium) — Missing retarget history allows a noncanonical target at the first difficulty boundary

Status to select: **Resolved**

```text
Resolved as recommended.

At every difficulty boundary the oracle now enforces Bitcoin's exact retarget: the header's nBits must equal the target computed from the previous target and the timestamps of the closing period's first and last blocks (_verifyDifficulty). If the first block's timestamp is not recorded, the header is refused with BlockHeaderOracle_PeriodStartMissing(height). There is no fallback to the factor-of-four bounds. The same check applies to replays inside the ring, and the linkage, timestamp and declared-target proof-of-work checks are unchanged.

A seed of 17 headers rarely contains its period's first block, so the owner records that block once with the new recordPeriodStart(header). The call requires a height that is a multiple of 2016 and not above the tip, the period's nBits (compared with a stored header of the same period) and valid proof of work, and it is write-once. The 80-byte header does not commit to its height, so the owner checks the hash for that height against independent sources before sending; docs/DEPLOYMENT.md describes the step. A boundary refused for a missing period start can be submitted again once the period start is recorded.

Commits:
https://github.com/Doefin/doefin-v2/commit/3adbe648a3c4d675513f893a0410bc50a995b9c6
https://github.com/Doefin/doefin-v2/commit/6e06fe46e7eb5ddddd68635ce2314813a511ac6c (deployment guide)

Tests: test/audit/DOE-02-missing-period-start.test.js. Tests that cross a boundary use real Bitcoin mainnet headers, because the exact rule needs real proof of work.

Live on Base Sepolia since block 72905034: Diamond 0x2f03d47520fb8bc8aDAab392BF280D99De7cAe3f, upgrade tx 0xb90329f4fe11bcbd8cbc8d0bb241c50e2f588098aa0c61670f8f1fe168fb3ffd.
```

## DOE-03 (Medium) — Integer difficulty truncation leads to incorrect threshold market payouts

Status to select: **Resolved**

```text
Resolved as recommended.

BlockHeaderUtils.exceedsDifficulty decodes the target, reverts on a zero target (BlockHeaderOracle_InvalidTargetNBits) and compares quotient and remainder: Yes when BASE_DIFFICULTY_TARGET / target > threshold, or when the quotient equals the threshold and BASE_DIFFICULTY_TARGET % target != 0. DifficultyThreshold resolution uses it.

DifficultyRange keeps the integer difficulty on purpose. Its buckets are [lower, upper) with integer bounds, and the exact difficulty falls in such a bucket exactly when its integer part does. docs/flows/CONDITION_LIFECYCLE.md described the threshold rule with >= and with the outcome slots swapped; it now matches the contract.

Commit: https://github.com/Doefin/doefin-v2/commit/c4523abb005db52e8cdeef482428d54790bd579b

Tests: test/audit/DOE-03-difficulty-truncation.test.js

Live on Base Sepolia since block 72905034: Diamond 0x2f03d47520fb8bc8aDAab392BF280D99De7cAe3f, upgrade tx 0xb90329f4fe11bcbd8cbc8d0bb241c50e2f588098aa0c61670f8f1fe168fb3ffd.
```

## DOE-13 (Medium) — Trading cutoff for oracle-resolved markets

Status to select: **Resolved**

```text
Resolved, enforced on-chain in the shared validation path as recommended. The policy, answering the questions in the recommendation:

1. Cutoff per question type. DifficultyThreshold and DifficultyRange: the last block of the period before the target's period (target - target % 2016 - 1). That block's header fixes the target period's difficulty, so the outcome is public from then on. MiningDuration: the window's end block (startBlockHeight + blockCount).

2. Where it is enforced. SettlementFacet._validateOrder, used by both matchOrders and fillOrder, calls LibOracleAdapter.enforceTradingOpen. Once the oracle's height reaches the cutoff, every order on that condition reverts TradingCutoffReached(conditionId, cutoffBlock). splitPosition, mergePositions and redeemPositions stay available.

3. Orders agreed before the cutoff. They do not settle after it. The contract cannot verify when an off-chain match was agreed, so it records no matching time and applies the cutoff at settlement, whenever the orders were matched.

4. Off-chain. The on-chain check follows the oracle's height, which lags Bitcoin, so it is a backstop. The operator stops earlier: for difficulty markets, the only oracle markets listed today, it stops admitting and matching orders 3 blocks before the deciding block (configurable) and cancels resting orders.

5. Recording. The cutoff is stored per condition when its question is created, in a new EIP-7201 namespace (LibQuestionStorage), and is readable through OracleAdapterFacet.getTradingCutoffBlock(conditionId). A condition without a question record (one with an external resolver, or one created before this upgrade) has no cutoff and returns 0.

Commits:
https://github.com/Doefin/doefin-v2/commit/c9fbc68b0583ac04ebd742ebea3e96937996790b
https://github.com/Doefin/doefin-v2/commit/039170f26e5d43fec7831b418ca82517c612630a (storage-location annotation)

Tests: test/audit/DOE-13-trading-cutoff.test.js (difficulty and duration cutoffs, same cutoff for every target in a period, split/merge/redeem after the cutoff, external resolver and pre-upgrade conditions).

Live on Base Sepolia since block 72905034: Diamond 0x2f03d47520fb8bc8aDAab392BF280D99De7cAe3f, upgrade tx 0xb90329f4fe11bcbd8cbc8d0bb241c50e2f588098aa0c61670f8f1fe168fb3ffd.
```

## DOE-04 (Low) — prepareCondition bypasses the managed lifecycle

Status to select: **Resolved**

```text
Resolved as recommended.

ConditionalTokensFacet.prepareCondition now writes the same managed condition record as ConditionManagerFacet.createCondition, with an empty metadata URI, and emits ConditionCreated. A condition prepared through the raw entry point can now be traded, cancelled and voided like any other.

Commit: https://github.com/Doefin/doefin-v2/commit/76e97f9f48105189d4e548c1b92ea953534612d6

Tests: test/audit/DOE-04-prepare-condition-lifecycle.test.js

Live on Base Sepolia since block 72905034: Diamond 0x2f03d47520fb8bc8aDAab392BF280D99De7cAe3f, upgrade tx 0xb90329f4fe11bcbd8cbc8d0bb241c50e2f588098aa0c61670f8f1fe168fb3ffd.
```

## DOE-05 (Low) — Missing pre-seed timestamps weaken median-time-past checks during early reorgs

Status to select: **Resolved**

```text
Resolved, with a narrower approach than the full recommendation.

_medianTimePast now reads all 11 ancestor timestamps by height and reverts BlockHeaderOracle_MissingAncestorTimestamp(height) if any of them is not recorded. A missing timestamp can no longer enter the median as zero, so the oracle cannot accept a timestamp at or below Bitcoin's median-time-past. This is the "require the full ancestor window" part of the recommendation; the recorded timestamps themselves mark the verified history.

We did not add storage for the ten timestamps before the seed. As a result, a reorg that replaces one of the first 11 seeded blocks is refused rather than verified: the earliest fork point is the 12th seeded block. That still leaves room for a 6-block reorg right after seeding, and one more block with each block submitted. docs/DEPLOYMENT.md now says to seed 17 headers that end at least 6 blocks below Bitcoin's tip. Near genesis (height below 11) the check reverts instead of using fewer ancestors; Doefin always seeds near Bitcoin's tip.

Neither deployed oracle is in that window: both are far past their seeded blocks.

Commits:
https://github.com/Doefin/doefin-v2/commit/2c2bf0068b524256f9226eb4460da6dacf53aefc
https://github.com/Doefin/doefin-v2/commit/263a85c1434a00057d51e79c35d2915500097d6d (test checks the exact error)
https://github.com/Doefin/doefin-v2/commit/ce79d832a2c81b9fb7faccfb75d7206a77b86726 (oracle fuzz harness models the seed window)

Tests: test/audit/DOE-05-pre-seed-median.test.js

Live on Base Sepolia since block 72905034: Diamond 0x2f03d47520fb8bc8aDAab392BF280D99De7cAe3f, upgrade tx 0xb90329f4fe11bcbd8cbc8d0bb241c50e2f588098aa0c61670f8f1fe168fb3ffd.
```

## DOE-06 (Low) — Nested redemptions and full-set merges do not accrue the resolved condition’s fee

Status to select: **Resolved**

```text
Resolved. Policy: the resolution fee applies whenever a resolved condition's positions are converted, including into a parent position.

Nested redeemPositions and nested full-set mergePositions now apply the condition's snapshotted rate to the gross amount and take the fee at conversion, as recommended. PayoutRedeemedToParentPosition now reports the net amount.

One difference from the recommendation: the fee is booked in units of the parent position (accruedPositionFees[parentPositionId]), not in collateral. The parent condition can still resolve against that position, and booking collateral there could make accruedFees exceed what the Diamond holds, breaking the solvency invariant balanceOf(Diamond) >= outstanding pairs + accruedFees. PositionFeeAccrued records the booking. getAccruedPositionFees(positionId) is the view.

Once the parent resolves, collectPositionFees converts the claim. For a root parent it pays the claim's value into accruedFees and emits FeeAccrued; anyone can call it, because the condition and index set are fixed by the position id. For a nested parent it moves the claim to the next parent, and only the owner can call it: collection ids are additive, so a caller could reach the fee position through a made-up parent and erase the claim by naming a losing outcome. No user funds were reachable that way, but the protocol's claim could be lost.

Commits:
https://github.com/Doefin/doefin-v2/commit/168020da26945a2a5d61e5770e60bbda8a59d69b
https://github.com/Doefin/doefin-v2/commit/f5b78b1e302a8a4e4867efdfe7d51f348b37ff5f (owner-only nested collection)

Tests: test/audit/DOE-06-nested-resolution-fee.test.js (nested redemption and merge, a claim moving up through a nested position, the made-up parent).

Live on Base Sepolia since block 72905034: Diamond 0x2f03d47520fb8bc8aDAab392BF280D99De7cAe3f, upgrade tx 0xb90329f4fe11bcbd8cbc8d0bb241c50e2f588098aa0c61670f8f1fe168fb3ffd.
```

## DOE-07 (Low) — EOAs can delegate order signing through the smart-wallet signature path

Status to select: **Resolved**

```text
Resolved as recommended.

registerOrderSigner reverts SignerRegistrationRequiresContract when the caller has no code and is enabling a signer; revocation (allowed = false) stays open to any caller. Type-1 verification refuses a maker without code with InvalidOrderSignature, which also neutralises any registration an EOA made before the fix, and isRegisteredSigner returns false for such a maker.

Commit: https://github.com/Doefin/doefin-v2/commit/3537f2d970030342567a937f5d514f1ee21cdba3

Tests: test/audit/DOE-07-eoa-signer-delegation.test.js covers EOA registration, type-1 verification against a registration made before the fix, an EOA's own type-0 order, and a contract wallet's registered signer accepted until the wallet revokes it.

Live on Base Sepolia since block 72905034: Diamond 0x2f03d47520fb8bc8aDAab392BF280D99De7cAe3f, upgrade tx 0xb90329f4fe11bcbd8cbc8d0bb241c50e2f588098aa0c61670f8f1fe168fb3ffd.
```

## DOE-15 (Low) — Unconditional binary complement lookup in getPositionInfo() reverts

Status to select: **Resolved**

```text
Resolved as recommended.

LibPositionRegistry.tryGetComplement returns (false, 0) for a market with three or more outcomes. MarketDataFacet.getPositionInfo uses it and returns complementId 0 for such a market. getComplement still reverts for callers that need a binary market. We also fixed a test helper (getCollectionId) that padded short values incorrectly.

Commit: https://github.com/Doefin/doefin-v2/commit/d3e68abc223055d6f825b0e451d44665f8460132

Tests: test/audit/DOE-15-position-info-multi-outcome.test.js

Live on Base Sepolia since block 72905034: Diamond 0x2f03d47520fb8bc8aDAab392BF280D99De7cAe3f, upgrade tx 0xb90329f4fe11bcbd8cbc8d0bb241c50e2f588098aa0c61670f8f1fe168fb3ffd.
```

## DOE-09 (Info) — Voiding a condition leaves its question queued

Status to select: **Resolved**

```text
Resolved as recommended.

voidCondition now removes the condition's question from its settlement-block queue (LibOracleAdapter.removeVoidedQuestion), which frees its place among the 25 allowed per settlement block, and counts it as resolved, so created == resolved + pending still holds. A question created before question records existed cannot be located; it is skipped at settlement as before.

Commit: https://github.com/Doefin/doefin-v2/commit/a461d2c6b159077d9a67312a707132833a275f96

Tests: test/audit/DOE-09-void-dequeues-question.test.js

Live on Base Sepolia since block 72905034: Diamond 0x2f03d47520fb8bc8aDAab392BF280D99De7cAe3f, upgrade tx 0xb90329f4fe11bcbd8cbc8d0bb241c50e2f588098aa0c61670f8f1fe168fb3ffd.
```

## DOE-10 (Info) — The closest timestamp query performs an exact lookup

Status to select: **Resolved**

```text
Resolved by documentation, the second option in the recommendation.

getTimestampBlock keeps its exact lookup. Its NatSpec in OracleAdapterFacet and IOracleAdapter now says it returns the height of the recorded header with exactly that timestamp, and 0 otherwise. It is an external view; no contract code calls it.

Commit: https://github.com/Doefin/doefin-v2/commit/63f4fb29d9aa65c482fcb470f85e20998b7a59fa
```

## DOE-11 (Info) — Incorrect code comments

Status to select: **Resolved**

```text
Resolved.

The comment on the small-exponent branch of BlockHeaderUtils.calculateDifficultyTarget now says that the branch shifts right, dividing by the power of two.

Commit: https://github.com/Doefin/doefin-v2/commit/760ae015419c0419b3339bd75e37028bc1586bbe
```

## DOE-12 (Info) — Complementary sell fees require a separate seller collateral allowance

Status to select: **Resolved**

```text
Resolved as recommended, in an earlier change merged before this round.

In _settleComplementary the buyer now pays the seller collateralAmount - sellerFee and sends the seller's fee to the Diamond together with its own fee in one transferFrom. A seller needs no collateral allowance. Every party pays and receives the same amounts as before, and each non-zero fee still emits its own FeeAccrued.

Commits:
https://github.com/Doefin/doefin-v2/commit/1e3c7005dad0873fc9aea83fe6c99390f7e90130
https://github.com/Doefin/doefin-v2/commit/ef4649c743f6f7d543df4ce3e7cca7782702b976 (both fees in one transfer)

Tests: test/unit/SettlementFacet/SettlementFacet.market-orders-pricing.test.js ("a seller with no allowance settles..." and "a seller with no allowance and no collateral at all still settles..."), added in https://github.com/Doefin/doefin-v2/commit/39b3358334d115f6ebe80275bf2f9da64c4eaf78

Live on Base Sepolia since block 72905034: Diamond 0x2f03d47520fb8bc8aDAab392BF280D99De7cAe3f, upgrade tx 0xb90329f4fe11bcbd8cbc8d0bb241c50e2f588098aa0c61670f8f1fe168fb3ffd.
```

## DOE-19 (Info) — Deployment-chain clock mismatch affects Bitcoin header timestamp validation

Status to select: **Resolved**

```text
Resolved by documentation, after checking Base's bound.

The two-hour future limit is measured against block.timestamp. On Base, a block's timestamp can be at most 1,800 seconds ahead of its L1 origin, so in the worst case the oracle accepts a header up to 2 h 30 min ahead of L1 time. Such a header still needs full proof of work, the required difficulty and the right parent. A lagging clock, for example after a sequencer outage, only refuses valid headers with BlockHeaderOracle_TimestampTooNew until it catches up; they can then be submitted again, so settlement is delayed but never wrong.

docs/ARCHITECTURE.md ("Clock assumption") records this and requires the drift to be checked before deploying on another chain. The MAX_FUTURE_BLOCK_TIME NatSpec in BlockHeaderUtils points to it.

Commit: https://github.com/Doefin/doefin-v2/commit/2ea9d931d72c40f1ef2cb85bfbeeb330421d0fa7
```

## DOE-21 (Discussion) — Fractional redemption payouts discard rounding remainders

Status to select: **Acknowledged (intended)**

```text
Confirmed: this is intended.

redeemPositions rounds each payout down. The loss is less than one raw unit per redeemed position (0.000001 USDC at 6 decimals), and rounding down guarantees that the Diamond never pays out more than the collateral backing the positions. Rounding up, or carrying remainders, could leave the last redeemer unable to redeem. The redeemPositions NatSpec now documents this.

Commit: https://github.com/Doefin/doefin-v2/commit/e07859b96d88660b2fb215bdfd685ad15c3898f1
```

## DOE-22 (Discussion) — Type-1 EIP-1271 verification is restricted to single 65-byte ECDSA signatures

Status to select: **Acknowledged (intended)**

```text
Confirmed: this is intended.

Signature type 1 means that order.signer produces one 65-byte ECDSA signature and the maker contract authorises that signer, either through EIP-1271 isValidSignature or by registering it with registerOrderSigner. A contract wallet with another format (several owners' signatures, passkeys or other non-ECDSA schemes) trades through a registered order signer that holds an ECDSA key. The trading Safes our app creates are 1-of-1, so their owner key signs directly.

The restriction applies only to order signatures. Protocol administration by the owner Safe goes through the Safe's own transactions and does not depend on how many owners it has.

The LibSignature NatSpec now documents the format.

Commit: https://github.com/Doefin/doefin-v2/commit/8a924056b21e8e7043ac0a0b99c9ef1c120c16b6
```

