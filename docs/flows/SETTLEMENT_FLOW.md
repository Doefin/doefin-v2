# Settlement Flow

This document explains the on-chain settlement system in Doefin V3. Settlement is the
final exchange of position tokens and collateral when matched orders are executed.

## Overview

Matching happens off-chain (see `MATCHING_MECHANISMS.md`); settlement happens on-chain.
The authorized operator submits matched orders to `SettlementFacet`, which validates and
atomically settles them through one of **three** settlement paths:

1. **Complementary** — direct position transfer between opposite orders on the same outcome.
2. **Mint** — pool collateral and call CTF `splitPosition` to create a complete outcome set.
3. **Merge** — collect a complete outcome set and call CTF `mergePositions` to redeem
   collateral.

There is no cross-currency settlement path — the cross-currency subsystem has been
removed. A single `matchOrders()` call can settle one taker against a **mix** of these
three match types; the match type is determined per maker.

```mermaid
graph TD
    A[Operator submits matchOrders] --> B[Validate Taker]
    B --> C{For each Maker}
    C --> D[Validate Maker + Determine Match Type]
    D --> E{Match Type?}
    E -->|Complementary| F[Direct Position/Collateral Swap]
    E -->|Mint| G[CTF splitPosition]
    E -->|Merge| H[CTF mergePositions]
    F --> I[Validate + Transfer Fees]
    G --> I
    H --> I
    I --> C
    C -->|Done| J[Update Taker Fill State]
```

## Settlement Architecture

### Core Components

- **`SettlementFacet`** — the operator-only entry point (`matchOrders`, `fillOrder`).
- **`SignatureVerifierFacet`** / **`LibSignature`** — EIP-712 verification (EOA + EIP-1271).
- **`LibDoefinOrder`** — the `DoefinOrder` struct, EIP-712 hashing, domain separator.
- **`LibOrderValidity`** — shared order-validity checks.
- **`LibCTFCondition`** — CTF `splitPosition` / `mergePositions` operations.
- **`LibERC1155`** — position-token transfers.
- **`LibSettlementStorage`** — isolated v3 storage (operator, paused flag, filled amounts).
- **`LibDoefinStorage`** — admin config (`feeReceiver`, `maxFeeRateBps`, `unitPerPair`).

### Entry Points

```solidity
function matchOrders(
    LibDoefinOrder.DoefinOrder calldata takerOrder,
    bytes calldata takerSignature,
    uint8 takerSignatureType,
    LibDoefinOrder.DoefinOrder[] calldata makerOrders,
    bytes[] calldata makerSignatures,
    uint8[] calldata makerSignatureTypes,
    uint128 takerFillAmount,
    uint128[] calldata makerFillAmounts,
    uint128[] calldata takerFees,
    uint128[] calldata makerFees
) external onlyOperator notPaused nonReentrant;
```

`fillOrder()` settles a single order leg. Both entry points are operator-only,
revert if trading is paused, and are reentrancy-guarded.

### Validation

The taker is validated once; each maker is validated inside the maker loop. Validation
covers signature verification, the order-validity invariants (collateral allow-listed,
non-zero `unit`, `pricePerToken <= unit`, not expired, not cancelled), and the fill cap
(the new fill must not overfill the order's remaining capacity). After the loop, the
contract asserts `sum(makerFillAmounts) == takerFillAmount`.

### Trading Cutoff

An oracle-resolved market stops settling once the oracle has accepted the Bitcoin block that
decides its outcome. The payout itself is written later (6 blocks after the target block), so
without a cutoff orders could be filled against a known result.

| Question type | Cutoff (first height at which settlement is refused) |
|---|---|
| Difficulty threshold / range | Last block of the 2016-block period before the target's: `target - target % 2016 - 1` |
| Mining duration | End block: `startBlockHeight + blockCount` |
| Condition with an external resolver | None on-chain |

- Both `matchOrders` and `fillOrder` enforce it for every order (`TradingCutoffReached`).
- The rule applies to settlement, not to matching. The Diamond cannot verify an off-chain matching
  time, so orders matched before the cutoff but not settled by then are refused.
- The cutoff follows the oracle's height, which lags Bitcoin. The matching service must stop
  earlier, some blocks before the deciding block; the on-chain check is the backstop.
- Markets created before this rule was deployed have no on-chain cutoff.
- `getTradingCutoffBlock(conditionId)` returns the height, or 0 when there is none.

### Taker Price Checks

- **Limit taker** — every leg must cross the taker's `pricePerToken` on its own, or the
  whole call reverts `InvalidMatch`.
- **Market taker** — a taker whose signed salt has the marker `0xef860c2e` in bits 32..63,
  so `salt = (ms << 64) | (marker << 32) | rand32`. It skips the per-leg check, and its
  `pricePerToken` is enforced after the legs as the exact all-in average, or the call
  reverts `TakerPriceBreached(takerHash)`:
  - buy: `(cash + fees) * unit <= pricePerToken * filled`
  - sell: `(cash - fees) * unit >= pricePerToken * filled`
- A market order as a maker or in `fillOrder` reverts `OrderCancelled(hash)`. One
  settlement per market order and a real expiry are off-chain rules.

## Complementary Settlement

### Use Case
Two orders trade the same outcome position on opposite sides (e.g. one BUYs and one SELLs
"Bitcoin Above $100K").

### Flow

```mermaid
sequenceDiagram
    participant Settlement as SettlementFacet
    participant ERC20 as Collateral Token
    participant ERC1155 as Position Tokens
    participant Fee as feeReceiver

    Settlement->>Settlement: _validateFee(buyerFee), _validateFee(sellerFee)
    Settlement->>ERC1155: transfer positions (seller -> buyer)
    Settlement->>ERC20: transfer collateral - sellerFee (buyer -> seller)
    Settlement->>Fee: transfer buyerFee + sellerFee in one payment (from buyer)
```

The fill price is the maker's `pricePerToken`. The buyer pays
`collateralAmount = maker.pricePerToken * fillAmount / unit` plus their own fee; the seller
delivers positions and receives the collateral minus their own fee. The seller's fee comes
out of proceeds, paid by the buyer on the seller's behalf, so a seller needs no ERC-20
allowance. Both fees reach the Diamond's fee bank in one transfer from the buyer, and each
non-zero fee still emits its own `FeeAccrued`.

## Mint Settlement

### Use Case
A BUY of outcome A is matched against a BUY of the complementary outcome B. Neither
counterparty holds position tokens, so the contract mints a complete outcome set from
pooled collateral.

### Example
- Taker: BUY YES at P_t = 606,000
- Maker: BUY NO at P_m = 450,000
- Effective price for the taker = `unit - P_m = 550,000`, which crosses the 606,000 ceiling.

### Flow

```mermaid
sequenceDiagram
    participant Settlement as SettlementFacet
    participant ERC20 as Collateral Token
    participant CTF as ConditionalTokens
    participant ERC1155 as Position Tokens
    participant Fee as feeReceiver

    Settlement->>Settlement: _validateFee(takerFee), _validateFee(makerFee)
    Settlement->>ERC20: collect takerCollateral + makerCollateral
    Settlement->>CTF: splitPosition(collateral, conditionId, partition, fill)
    Settlement->>ERC1155: outcome A -> taker
    Settlement->>ERC1155: outcome B -> maker
    Settlement->>Fee: transfer takerFee + makerFee
```

### Economics
The maker pays exactly their committed price; the taker pays the effective price:

```solidity
uint256 makerCollateral = (uint256(maker.pricePerToken) * uint256(fillAmount)) / unit;
uint256 takerCollateral = uint256(fillAmount) - makerCollateral;
```

Crossing is enforced by `taker.pricePerToken + maker.pricePerToken >= unit`. The 1-wei
integer-division rounding surplus flows to the taker by construction; this is intentional.

## Merge Settlement

### Use Case
A SELL of outcome A is matched against a SELL of the complementary outcome B. Both
counterparties hold position tokens; the contract collects a complete set and redeems it
back to collateral.

### Flow

```mermaid
sequenceDiagram
    participant Settlement as SettlementFacet
    participant ERC1155 as Position Tokens
    participant CTF as ConditionalTokens
    participant ERC20 as Collateral Token
    participant Fee as feeReceiver

    Settlement->>Settlement: _validateFee(takerFee), _validateFee(makerFee)
    Settlement->>ERC1155: collect outcome A (taker) + outcome B (maker)
    Settlement->>CTF: mergePositions(collateral, conditionId, partition, fill)
    Settlement->>ERC20: takerPayout -> taker
    Settlement->>ERC20: makerPayout -> maker
    Settlement->>Fee: transfer takerFee + makerFee
```

### Economics
The maker receives exactly their committed price; the taker receives the remainder:

```solidity
uint256 makerPayout = (uint256(maker.pricePerToken) * uint256(fillAmount)) / unit;
uint256 takerPayout = uint256(fillAmount) - makerPayout;
```

Crossing is enforced by `taker.pricePerToken + maker.pricePerToken <= unit`.

## Fee Management in Settlement

Trading fees are **operator-supplied**. The off-chain operator computes the symmetric
bell-curve fee (`fee ∝ min(price, 1-price) * fillAmount`) and passes the per-leg fee
amounts into `matchOrders()` / `fillOrder()`. The fee is **not** signed by the maker and
**not** computed on-chain.

The contract enforces an admin-set ceiling in `SettlementFacet._validateFee` for every
leg:

```
fee <= cashValue * maxFeeRateBps / 10000
fee <= proceeds
```

where `cashValue` is the contract-derived per-party collateral value of the leg.

- `maxFeeRateBps` is set by the admin via `AdminConfigFacet.setMaxFeeRate`, bounded by the
  hard ceiling constant `MAX_FEE_RATE_BPS_CAP = 1000` (10%).
- The check is **fail-closed**: a `maxFeeRateBps` of 0 forbids any non-zero fee.
- All fees are transferred to the admin-configurable `feeReceiver`
  (`AdminConfigFacet.setFeeReceiver`). The operator never receives fees.

There is no global trading-fee rate in storage, no maker/taker fee split, and no signed
`feeRateBps`. The `MAX_FEE_RATE_BPS` constant from earlier designs no longer exists.

### Resolution Fee (Distinct from Trading Fees)

A separate `resolutionFeeBps` redemption fee is charged in `ConditionalTokensFacet` when
winning positions are redeemed via `redeemPositions()`. It is configured in
`AdminConfigStorage` and is unrelated to the per-trade settlement fees described above. For nested
positions, see "Fee Model" in [ARCHITECTURE.md](../ARCHITECTURE.md#fee-model).

## State Management

Settlement state lives in `LibSettlementStorage`:

- `operator` — the single authorized settlement caller.
- `tradingPaused` — global pause flag.
- `orderHashToFilledAmount` — per-order cumulative filled amount, the basis of the
  fill-cap check and partial-fill accounting.

After a successful `matchOrders` call, the taker's filled amount is incremented by
`takerFillAmount` and an `OrderSettled` event is emitted.

## Atomicity and Errors

Each `matchOrders` call is atomic — any failing leg reverts the whole transaction. Common
reverts: `TradingIsPaused`, `UnauthorizedOperator`, `MismatchedInputLengths`,
`InvalidOrderSignature`, `OrderCancelled`, `OrderOverfilled`, `InvalidMatch`, `ZeroAmount`,
`FeeExceedsMaxRate`, `FeeExceedsProceeds`, `TakerPriceBreached`, `TradingCutoffReached`.

This settlement system gives reliable, atomic, and trustless execution of all three trade
types while keeping order creation and matching off-chain.
