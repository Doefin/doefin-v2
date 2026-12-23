# CertiK round 2 — dashboard replies (preliminary report of 9 December 2026)

One reply per finding, to paste into the CertiK dashboard, with the status to select there.

The report has 25 findings. Fifteen are the round-1 findings word for word (DOE-02 to 07, 09 to 13,
15, 19, 21 and 22): they keep their round-1 replies in [round-1-replies.md](round-1-replies.md),
unchanged. The ten new findings are below.

Before pasting:

- Fill in `<PR>` and `<MERGE>` once the round-2 PR is merged. The commit links work once the
  branch is pushed, and stay valid after a merge commit (not a squash).
- DOE-01, DOE-14 and DOE-24 are drafts that wait on decisions (marked **DRAFT**). Do not paste them yet.

## General note — Remediation summary (round 2)

Status to select: **No status: overall comment**

```text
Remediation for the Doefin findings (preliminary report of 9 December 2026).

Code: https://github.com/Doefin/doefin-v2, branch dev. The fifteen findings carried over from the report of 4 December 2026 are fixed in PR #42 (merge commit af10a85fcb94a93db4dba2a6064e7bfb7e40a76f) and keep their earlier replies. The new findings are fixed in PR <PR> (merge commit <MERGE>). Each finding's reply lists its commits.

Tests: every code fix has a regression test in test/audit/DOE-<id>-*.test.js. Where a test says [pre-fix: ...], we ran it against the code before the fix and it failed as described. The full Hardhat suite passes (1,107 tests).

Deployment: the round-1 fixes are live on Base Sepolia since block 72905034, and the round-2 fixes since block 75627821 (upgrade tx 0x02def7357bb017e3275827bb983ae67035a079f0823b501f90480a9b343c59bd), both on Diamond 0x2f03d47520fb8bc8aDAab392BF280D99De7cAe3f. The new facets and the cut's initializer are verified on Basescan. Base mainnet has not been upgraded yet.
```

## DOE-23 (Medium) — Miners control the end header timestamp and select the winning mining duration bucket

Status to select: **Resolved**

```text
Resolved as recommended: MiningDuration market creation is disabled.

createConditionWithMetadata now reverts OracleAdapter_QuestionTypeDisabled for MiningDuration, as it already did for BlockCount. Only DifficultyThreshold and DifficultyRange markets can be created. The resolution code is unchanged, so a MiningDuration question created before the upgrade still resolves as before. The upgrade checked the MiningDuration queues for the two difficulty periods above the oracle's tip and found none open on Base Sepolia.

The same change removes the MiningDuration part of DOE-27: a start height that Bitcoin has already mined can no longer be used.

If mining-duration markets return, they will need a resolution source that the miner of one block cannot steer.

Commit: https://github.com/Doefin/doefin-v2/commit/0e44c1af8f9c16951021964ea5a41109b9e37f9c

Tests: test/audit/DOE-23-mining-duration-disabled.test.js. It also shows the attack on a market created before the change: with natural timestamps a 12-block question resolves to the middle bucket; with the end header's timestamp set to MTP+1 or to two hours ahead, the miner of that header picks the first or the last bucket.

Live on Base Sepolia since block 75627821: Diamond 0x2f03d47520fb8bc8aDAab392BF280D99De7cAe3f, upgrade tx 0x02def7357bb017e3275827bb983ae67035a079f0823b501f90480a9b343c59bd.
```

## DOE-25 (Low) — Unsupported ERC1155 receipt potentially locks third-party tokens

Status to select: **Resolved**

```text
Resolved as recommended.

ERC1155ReceiverFacet is deleted and no longer in the deployment scripts. The upgrade removed its two selectors (onERC1155Received 0xf23a6e61, onERC1155BatchReceived 0xbc197c81) from the live Diamond. Its initializer (CertiKRound2Init) clears the IERC1155TokenReceiver flag (0x4e2312e0), and DiamondInit no longer sets it for new Diamonds. A safe transfer of an outside ERC-1155 token to the Diamond now reverts.

Doefin's own position transfers are unaffected: LibERC1155 skips the receiver check when the recipient is the Diamond itself, so merges and Mint settlement work as before.

Commit: https://github.com/Doefin/doefin-v2/commit/4eb0040d6c372702d7500ed80a8552a454f9ebfe

Tests: test/audit/DOE-25-erc1155-receiver-removed.test.js, test/audit/CTF-008-*.test.js

Live on Base Sepolia since block 75627821: Diamond 0x2f03d47520fb8bc8aDAab392BF280D99De7cAe3f, upgrade tx 0x02def7357bb017e3275827bb983ae67035a079f0823b501f90480a9b343c59bd.
```

## DOE-26 (Low) — External oracle can resolve a legacy condition during an in-flight settlement

Status to select: **Resolved**

```text
Resolved, with both recommended measures.

1. reportPayouts takes the shared reentrancy lock. A call from a settlement callback reverts ReentrantCall, and the whole settlement reverts with it.
2. matchOrders and fillOrder check the market again after their transfers (SettlementFacet._enforceMarketOpen): the condition must still be active, unresolved and before its trading cutoff (DOE-13). If not, the whole settlement reverts.

The lock alone does not cover two related paths, so the re-check is needed too:
- Header submission is permissionless and takes no lock. A callback could submit the Bitcoin header that reaches a market's trading cutoff and still settle. It now reverts TradingCutoffReached.
- A market-maker contract could cancel its own market from the callback. It now reverts ConditionNotActive.

Commit: https://github.com/Doefin/doefin-v2/commit/f6332bfa17454ac90be3ff2e423b98efa1ad6cc8

Tests: test/audit/DOE-26-resolution-during-settlement.test.js (seven tests: your case through matchOrders and fillOrder, a callback that swallows the failure, the header submission, and the cancellation). Against the code before the fix, all six attack tests succeed.

Live on Base Sepolia since block 75627821: Diamond 0x2f03d47520fb8bc8aDAab392BF280D99De7cAe3f, upgrade tx 0x02def7357bb017e3275827bb983ae67035a079f0823b501f90480a9b343c59bd.
```

## DOE-27 (Low) — Timestamp-only oracle freshness check allows creation of conditions whose answers are already known

Status to select: **Resolved**

```text
Resolved as recommended: creation now requires a height lag margin.

enforceDifficultyUndecided takes a margin. createConditionWithMetadata passes CREATION_LAG_MARGIN_BLOCKS = 36 to both difficulty validators, so a market is refused once (oracle height + 1 + 36) / 2016 >= target / 2016. The deciding period must start more than 36 blocks after the oracle's tip.

The margin works with the staleness limit. The upgrade set maxOracleStaleness to 3600 seconds in the same transaction; it was 10800. With the oracle's tip at most an hour old, Bitcoin has mined on average 6 blocks since that tip. The chance it has mined 37 or more, enough to reach the deciding block, is about 1e-17 (Poisson, mean 6). A miner may stamp a header up to two hours ahead of real time, which stretches the window to three hours in the worst case. The chance is then about 6e-5, and it also needs the oracle to stall for those hours. The limit gates market creation only; settlement and redemption never depend on it.

The MiningDuration case in the description no longer applies: those markets can no longer be created (DOE-23).

Commit: https://github.com/Doefin/doefin-v2/commit/e8a19e036b58638db46307ca2ecd64dbd52abedc

Tests: test/audit/DOE-27-oracle-lag-margin.test.js (your example is refused; 36 blocks before the deciding block is refused and 37 is allowed; a later period is unaffected), test/audit/ORC-006-decided-market-creation.test.js

Live on Base Sepolia since block 75627821: Diamond 0x2f03d47520fb8bc8aDAab392BF280D99De7cAe3f, upgrade tx 0x02def7357bb017e3275827bb983ae67035a079f0823b501f90480a9b343c59bd.
```

## DOE-16 (Informational) — Buy-fee treatment differs between operator fills and order matching

Status to select: **Resolved**

```text
Resolved: a buyer's fee is now added to the price on both routes.

The intended convention is the one matchOrders uses. A buyer pays price × fill plus its fee, and a seller receives price × fill less its fee. _executeOperatorFill now does the same for a buy: the buyer pays price × fill to the operator and the fee on top to the Diamond. The sell side is unchanged. Both sides go through _validateFee, so the admin ceiling (maxFeeRateBps of the cash value) still applies. The NatSpec of fillOrder states the convention.

fillOrder has no caller in our backend today; it settles through matchOrders only.

Commit: https://github.com/Doefin/doefin-v2/commit/acf3e28cd2d86ba573e68699324a644018ff7488

Tests: test/audit/DOE-16-operator-fill-fee.test.js (the same buy costs the buyer the same through both routes; the sell is unchanged; the ceiling holds)

Live on Base Sepolia since block 75627821: Diamond 0x2f03d47520fb8bc8aDAab392BF280D99De7cAe3f, upgrade tx 0x02def7357bb017e3275827bb983ae67035a079f0823b501f90480a9b343c59bd.
```

## DOE-17 (Informational) — Market data interface omission

Status to select: **Resolved**

```text
Resolved as recommended.

DiamondInit imports IMarketData and registers type(IMarketData).interfaceId (0xacd3c055). The live Diamond got the same flag from the upgrade's initializer (CertiKRound2Init). IOracleAdapter stays unregistered on purpose: two of its functions, reportOutcome and linkConditionToFeed, are not routed.

Commit: https://github.com/Doefin/doefin-v2/commit/cadab202e0c630c35a3506dddbc640465a25df93

Tests: test/audit/DOE-17-market-data-interface.test.js (the id is claimed and every IMarketData selector is routed; IOracleAdapter is not claimed; the upgrade sets the flag on an existing Diamond)

Live on Base Sepolia since block 75627821: Diamond 0x2f03d47520fb8bc8aDAab392BF280D99De7cAe3f, upgrade tx 0x02def7357bb017e3275827bb983ae67035a079f0823b501f90480a9b343c59bd.
```

## DOE-18 (Informational) — Resolved conditions can be marked cancelled

Status to select: **Resolved**

```text
Resolved as recommended.

cancelCondition reverts ConditionAlreadyResolved when the condition has a payout denominator. The check comes before the active check, so a resolved condition is never also cancelled and no ConditionCancelled event is emitted for it.

Commit: https://github.com/Doefin/doefin-v2/commit/5d2587ad9efb61eb2a2b7669eba1eda98cf92f0e

Tests: test/audit/DOE-18-cancel-resolved-condition.test.js

Live on Base Sepolia since block 75627821: Diamond 0x2f03d47520fb8bc8aDAab392BF280D99De7cAe3f, upgrade tx 0x02def7357bb017e3275827bb983ae67035a079f0823b501f90480a9b343c59bd.
```

## DOE-01 (Centralization) — Centralization risks — **DRAFT, waits on the governance decision**

Status to select: **Partially Resolved** (or **Resolved** once all three items below are live)

```text
<DRAFT — fill in once the timelock and the multi-signer Safe are deployed>

The privileged roles are being moved behind a timelock and a multi-signer Safe:

1. Timelock: the Diamond's owner becomes an OpenZeppelin TimelockController with a 7-day minimum delay (<TIMELOCK ADDRESS>). The Safe is the only proposer and canceller; the timelock has no admin. Every owner action that can hurt users waits 7 days in public: diamondCut, transferOwnership, setOperator, addMarketMaker, addCollateralToken, setFeeReceiver, setResolutionFeeBps, setMaxFeeRate, setMaxOracleStaleness, condition creation and voiding, oracle seeding (initializeBlockHeaderOracle, recordPeriodStart), nested collectPositionFees.
2. Guardian: a small set of protective actions stays immediate, through the Safe as guardian: pause and unpause trading, cancelCondition, removeMarketMaker, removeCollateralToken (split only; merge and redeem keep working) and withdrawFees (it can only pay the fee receiver the timelock set).
3. Multisig: the Safe moves from 1-of-1 to <M>-of-<N>. Signers: <ADDRESSES>.
4. Transparency: pending timelock operations are shown in the Doefin app during their delay. Announcement: <BLOG LINK>.

The operator key (matchOrders / fillOrder) stays a hot key by design. It cannot move user funds outside signed orders, and the fee it passes is capped on-chain by maxFeeRateBps.
```

## DOE-14 (Centralization) — Centralized control of contract upgrade — **DRAFT, waits on the governance decision**

Status to select: **Partially Resolved** (or **Resolved** once live)

```text
<DRAFT — fill in once the timelock and the multi-signer Safe are deployed>

diamondCut is owner-only, and the owner becomes the TimelockController described in our DOE-01 reply (<TIMELOCK ADDRESS>, 7-day minimum delay, proposer and canceller the <M>-of-<N> Safe <SAFE ADDRESS>, no admin). Every upgrade is therefore visible on-chain, and in the Doefin app, for 7 days before it can execute, so users can exit first. The guardian path described in DOE-01 cannot upgrade. Announcement: <BLOG LINK>.
```

## DOE-24 (Discussion) — Fee-free direct splits and ERC-1155 transfers can bypass operator-supplied trading fees — **DRAFT, waits on the product decision**

Status to select: **Acknowledged** (if the fee is meant for orderbook trades only)

```text
<DRAFT — confirm the policy first>

The trading-fee policy is route-specific. Trading fees pay for the operator's matching service and apply to matchOrders and fillOrder only. splitPosition, mergePositions and ERC-1155 transfers are standard conditional-token operations and stay fee-free, as in Gnosis CTF. The split stays fully collateralised, so no user is exposed. The protocol also charges a resolution fee on redemption, and on a full-set merge of a resolved condition, and that applies to positions however they were acquired.
```
