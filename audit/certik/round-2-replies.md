# CertiK round 2 — dashboard replies (preliminary report of 9 December 2026)

One reply per finding, to paste into the CertiK dashboard, with the status to select there.

The report has 25 findings. Fifteen are the round-1 findings word for word (DOE-02 to 07, 09 to 13,
15, 19, 21 and 22). The report shows them as Pending again: paste their round-1 replies from
[round-1-replies.md](round-1-replies.md) again, unchanged. The ten new findings are below.

Before pasting:

- DOE-01 and DOE-14: select **Partially Resolved** while only Base Sepolia runs the governance
  setup; once Base mainnet does, update the reply with its addresses and select **Mitigated**.

## General note — Remediation summary (round 2)

Status to select: **No status: overall comment**

```text
Remediation for the Doefin findings (preliminary report of 9 December 2026).

Code: https://github.com/Doefin/doefin-v2, branch dev. The fifteen findings carried over from the report of 4 December 2026 are fixed in PR #42 (merge commit af10a85fcb94a93db4dba2a6064e7bfb7e40a76f) and keep their earlier replies. The new findings are fixed in PR #44 (merge commit 2b211aa6ce246cef09fe1a4f869e6120f0f8b8e4). Each finding's reply lists its commits.

Tests: every code fix has a regression test in test/audit/DOE-<id>-*.test.js. Where a test says [pre-fix: ...], we ran it against the code before the fix and it failed as described. The full Hardhat suite passes (1,134 tests).

Deployment: the round-1 fixes are live on Base Sepolia since block 72905034, and the round-2 fixes since block 75627821 (upgrade tx 0x02def7357bb017e3275827bb983ae67035a079f0823b501f90480a9b343c59bd), both on Diamond 0x2f03d47520fb8bc8aDAab392BF280D99De7cAe3f. The new facets and the cut's initializer are verified on Basescan. Since block 75653588 that Diamond's owner is an OpenZeppelin AccessManager behind a 2-of-3 Safe, with a separate guardian Safe (DOE-01, DOE-14). Base mainnet has not been upgraded yet.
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

cancelCondition reverts ConditionAlreadyResolved when the condition has a payout denominator. The check comes before the active check, so cancelCondition can no longer mark a resolved condition cancelled, and emits no ConditionCancelled event for one. The upgrade does not rewrite earlier state: its initializer (CertiKRound2Init) only sets ERC-165 flags, so a condition that was resolved and then cancelled before block 75627821 keeps both flags. Cancelling before resolution is unchanged: a cancelled market is still resolved afterwards, by voidCondition or by its oracle question.

Commit: https://github.com/Doefin/doefin-v2/commit/5d2587ad9efb61eb2a2b7669eba1eda98cf92f0e

Tests: test/audit/DOE-18-cancel-resolved-condition.test.js

Live on Base Sepolia since block 75627821: Diamond 0x2f03d47520fb8bc8aDAab392BF280D99De7cAe3f, upgrade tx 0x02def7357bb017e3275827bb983ae67035a079f0823b501f90480a9b343c59bd.
```

## DOE-01 (Centralization) — Centralization risks

Status to select: **Partially Resolved** while only Base Sepolia runs it; **Mitigated** once Base mainnet does

```text
The owner key can no longer act alone, or at once.

1. Delay. The Diamond's owner is an unmodified OpenZeppelin AccessManager (5.3.0), 0xC45ab87c4D3A2630Aa11f956C38F6ca29aE5E257. The Diamond's code does not change: every owner-only function still checks msg.sender == owner(), and only the manager passes that check now. The manager forwards a call only when the caller holds the function's role and, for a delayed role, scheduled the call at least the delay before. The delay is 7 days on Base mainnet (3 hours on Base Sepolia, for testing). Scheduling emits OperationScheduled with the target, the full calldata and the time the call may run; it may run during one week after that, and is void otherwise.
   Delayed, owner Safe only: diamondCut, transferOwnership, setOperator, addMarketMaker, addCollateralToken, setFeeReceiver, setResolutionFeeBps, setMaxFeeRate, setMaxOracleStaleness, setTokenSymbol, createCondition, prepareCondition, voidCondition, initializeBlockHeaderOracle, recordPeriodStart, and collectPositionFees on its nested path. The manager's own settings (roles, members, delays, which function needs which role) take the same delay.
   Immediate, owner Safe: pauseTrading, unpauseTrading, cancelCondition, removeMarketMaker, removeCollateralToken and withdrawFees. Each only stops something, or pays accrued fees to the fee receiver, which itself changes only after the delay. removeCollateralToken stops trading in that token; split, merge and redeem do not read the allow-list, so no position is locked.
   A function the plan does not name needs the manager's admin role, which also waits the delay. A test reads the compiled AST of the fifteen facets and fails if the plan misses any owner-only function, so a later facet cannot add one that escapes it.
2. Guardian. A separate Safe, 0x6440ed7c60dCC7cc4C17B067BfAea5573d46504e (1-of-2, no signer in common with the owner Safe), can pause trading and cancel any pending delayed call, including a change to the manager's own settings. It can do nothing else. It cannot cancel its own removal, so it cannot entrench itself; removing it takes the full delay, in public.
3. Multisig. The owner Safe 0x01249C1cCb65d67f6490D6FC45ee0592d5c3cC37 is now 2-of-3 (it was 1-of-1). Signers: 0x4EB98f6284C41142f8bEc04Bdb08A75f37592894, 0xa9747c7F018D2887EA2c58843C9519133CAcf37E, 0xA0f6f131ABa3BaF2cBe82CB1f1E3f02FF4c50A32 (tx 0x943aa83545d87c1975eeac1d2bd9a502a08e7f227608a7800cc0f2707442dde1). The account that deployed the manager holds no role: it renounced its admin role in the configuration transaction.

Live on Base Sepolia: manager 0xC45ab87c4D3A2630Aa11f956C38F6ca29aE5E257 (verified on Basescan), configured in 0xa2677989d6b5ab00fb7c0e71f5ed962cefe24f9ced9c663cb063d9600266e83b, ownership handed over in 0xbab2d189efa62dcffd85f4c5a7fb94192ebbb482ba5360f0b702b3510a479973 (block 75653588). Base mainnet moves to the same setup, with the 7-day delay, after its pending upgrades. Pending calls will be shown in the Doefin app during their delay. Plan, scripts and checks: scripts/governance/; tests: test/audit/DOE-01-14-governance-delay.test.js.

The operator key (matchOrders, fillOrder) stays a hot key by design. It settles only orders users signed, at their prices, and the fee it passes is capped on-chain by maxFeeRateBps. Market makers create markets whose resolver is always the Diamond's own oracle.
```

## DOE-14 (Centralization) — Centralized control of contract upgrade

Status to select: **Partially Resolved** while only Base Sepolia runs it; **Mitigated** once Base mainnet does

```text
diamondCut waits the 7-day delay described in our DOE-01 reply. The Diamond's owner is the AccessManager 0xC45ab87c4D3A2630Aa11f956C38F6ca29aE5E257, and only the 2-of-3 owner Safe 0x01249C1cCb65d67f6490D6FC45ee0592d5c3cC37 can schedule an upgrade. The schedule is public from the moment it is made: OperationScheduled carries the whole cut calldata, the facet addresses and the init call included. The upgrade can run only 7 days later, so users can review it, and exit, first. The guardian Safe 0x6440ed7c60dCC7cc4C17B067BfAea5573d46504e can cancel a pending upgrade and cannot upgrade. transferOwnership, which would move the upgrade right elsewhere, and every change to the manager's own settings wait the same delay.

Live on Base Sepolia (3-hour delay, for testing) since block 75653588, handover 0xbab2d189efa62dcffd85f4c5a7fb94192ebbb482ba5360f0b702b3510a479973. Base mainnet follows after its pending upgrades.
```

## DOE-24 (Discussion) — Fee-free direct splits and ERC-1155 transfers can bypass operator-supplied trading fees

Status to select: **Acknowledged (intended)**

```text
Confirmed: the trading-fee policy is route-specific, by design.

Trading fees pay for the operator's matching service, so they apply only to trades settled through matchOrders and fillOrder. splitPosition, mergePositions and ERC-1155 transfers are standard conditional-token operations and stay fee-free, as in Gnosis CTF and on Polymarket. The Doefin app offers split and merge on every market page. A split is always fully collateralised, so the sequence you describe puts neither users' nor the protocol's funds at risk. It is still recorded on-chain, by the PositionSplit and TransferSingle events, though not as an order fill. Parties who trade this way must find each other and settle the payment between themselves, without the orderbook's prices or its atomic settlement.

The fee that applies however positions were acquired is the resolution fee (resolutionFeeBps, at most 5%), charged on redemption and on a full-set merge of a resolved condition. It is set to 0 on Base Sepolia and Base mainnet today.

We will not add a fee to splits or restrict transfers. A split fee would also charge market makers for the inventory they quote, and would not stop the transfer of positions already held. Limiting splits, merges or transfers to the operator would make every exit depend on it, which adds to the centralisation raised in DOE-01.
```
