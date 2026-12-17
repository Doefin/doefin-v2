# First block of a difficulty period (DOE-02)

`period-starts.json` holds the real Bitcoin mainnet headers of blocks 40320, 687456 and 969696.
Each is the first block of the 2016-block period that closes at a boundary used by the tests
(42336, 689472 and 971712).

Bitcoin's retarget rule needs the timestamp of that block. An oracle seeded in the middle of the
period does not have it, so the tests supply it through `recordPeriodStart` before they cross the
boundary, exactly as a deployment must.

## Source

Fetched 2026-12-15 from mempool.space:

```
curl -s https://mempool.space/api/block-height/<h>       # -> block hash
curl -s https://mempool.space/api/block/<hash>/header     # -> raw 80-byte header (hex)
```

Every `blockHash` is re-derived by double-SHA256 of `rawHeader`, equals the hash mempool.space
returns for the height, and meets the header's own nBits target.
