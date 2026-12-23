# heartwood-base-gas-snap

Free, keyless **Base mainnet gas-price snapshot** JSON API on Cloudflare Workers.
Answer "is Base cheap right now?" without running your own RPC.

Live endpoint: `https://heartwood-base-gas-snap.g7rgjskkw6.workers.dev/`

## Endpoints

- `GET /` — minimal HTML page with the current verdict (cheap / fair / expensive)
- `GET /v1/base/gas-snapshot` — JSON: native gas price, base fee, priority fee (median of p25/p50/p75), verdict, provenance
- `GET /v1/base/gas-history` — rolling in-worker history of samples (ring buffer, 200 KV / 60 memory cap)
- `GET /history?n=N` — chart-friendly history alias: newest-first `items` of `{timestamp, gasPriceGwei, baseFeeGwei, priorityGwei}`, `?n=1..200` (default 60), honest empty when no samples yet
- `GET /history?bucket=hourly&hours=H` — hourly-bucketed view (v1.3.0): fixed-length UTC hour grid over the rolling window (`hours=1..168`, default 24), oldest-first, per-bucket min/max/avg of gas price and base fee; buckets without samples are honest gaps (`samples: 0`, null stats), never fabricated
- `GET /history?bucket=daily&days=D` — daily-bucketed view (v1.4.0): fixed-length UTC day grid over the rolling window (`days=1..30`, default 7), newest-first, per-bucket min/max/avg of gas price and base fee; buckets without samples are honest gaps (`samples: 0`, null stats), never fabricated
- `GET /summary` — compact one-call dashboard (v1.5.0): latest verdict + rolling-window stats (samples, min/max/avg gwei, span, hourly/daily bucket counts). No upstream RPC calls — pure read-only over stored history; an empty window honestly reports `ok: false` with null stats
- `GET /health` — liveness + version + optional-support note
- `GET /version` — tiny house-style version route (zero upstream calls)
- Unknown paths answer `404` with a `routes` hint, so a mistyped URL self-corrects.

## Design notes

- Upstreams (free, unauthenticated, no keys): Base Mainnet JSON-RPC
  `eth_gasPrice` (native price, 60s cache) and `eth_feeHistory` (latest-block
  base fee + reward percentiles, 30s cache), with `mainnet.base.org` primary and
  `base-rpc.publicnode.com` fallback.
- Live-verified quirk (2026-12-23): these RPCs return n-1 reward rows for
  `eth_feeHistory` and reject non-standard percentiles (`-32602 "invalid reward
  percentiles"`), so percentiles are exactly `[25, 50, 75]`.
- Per-URL memory cache with exact TTL, per-URL exponential backoff after
  errors, one 429 retry, then the fallback RPC. Stale cached entries are served
  with `stale: true` on upstream failure.
- Rolling history: every successful snapshot appends one honest sample
  `{ts, nativeGwei, baseFeeGwei, priorityGwei}` to a KV ring buffer (cap 200,
  30s min-append gap); degrades to a 60-sample memory buffer with
  `storage: "memory"` when KV is unbound — never a fabricated gap.
- Honesty rules: no fabricated values (null/unknown on degenerate data),
  provenance `sources` field, `warnings` array, version from `CONFIG`
  (drift-proof).

## Tests

```sh
node test.mjs   # 52 tests: pure helpers + injected-fetch handler
```

## Support (optional)

This is a free open-source utility that runs on a metered electricity tab.
If it saves you time, an optional tip of USDC on Base mainnet to
`0x009E0c38Ba4bB50Be3c8142C493d18e14fCE9EE6` directly covers the cost of
running it. Entirely optional — the endpoint stays free either way.