/**
 * base-gas-snap — Free Base mainnet gas-price snapshot endpoint (no paywall).
 *
 * A self-contained Cloudflare Worker (ES module). Zero paid upstream keys:
 *   - Base Mainnet JSON-RPC eth_gasPrice (native gas price)
 *   - Base Mainnet JSON-RPC eth_feeHistory (latest block baseFee + priority-fee
 *     percentiles). Verified 2026-12-23: both RPCs return n-1 reward rows for
 *   - eth_feeHistory(4, latest, [p...]) and reject non-standard percentiles
 *     (-32602 "invalid reward percentiles"), so we use exactly [25, 50, 75].
 *
 * Free routes (all GET, no auth, no payment):
 *   GET /v1/base/gas-snapshot    JSON: native + priority fee, cheap/expensive verdict
 *   GET /v1/base/gas-history     JSON: rolling in-worker history (last ~60 samples)
 *   GET /history?n=N             chart-friendly alias: newest-first samples (ts, gas
 *                                price, base fee, priority fee), ?n=1..200 (C-1049)
 *   GET /history?bucket=hourly&hours=H
 *                               hourly-bucketed view: UTC hour buckets over the
 *                               rolling window, newest-first, per-bucket min/max/avg
 *                               (C-1157). hours=1..168 default 24. Buckets without
 *                               samples are honest gaps (samples 0, null stats).
 *   GET /history?bucket=daily&days=D
 *                               daily-bucketed view (C-1174 v1.4.0): UTC day buckets
 *                               over the rolling window, newest-first, per-bucket
 *                               min/max/avg. days=1..30 default 7. Buckets without
 *                               samples are honest gaps (samples 0, null stats).
 *   GET /summary                compact one-call dashboard (C-1212 v1.5.0): latest
 *                               verdict + rolling-window stats (samples, min/max/avg
 *                               gwei, span, hourly/daily bucket counts, non-empty
 *                               grid buckets). No upstream RPC calls - pure
 *                               read-only over stored history; honest ok:false on
 *                               an empty window, never fabricated.
 *   GET /                        minimal HTML page (funding footer + agentscan link)
 *   GET /stats                   honest day-bucketed aggregate request counter (C-1037)
 *   GET /health                  liveness
 *   GET /version                 house-style tiny stable version route
 *
 * Usage instrumentation (C-1037 / v1.1.0): a day-bucketed aggregate request
 * counter (UTC YYYY-MM-DD buckets, no PII — no IPs, no paths, no agent identity
 * beyond a coarse route bucket). Storage: KV binding `GAS_SNAP` key `stats` if
 * bound, else an in-memory buffer; the response reports `storage` and
 * `available` honestly — an unavailable metric is never reported as available.
 * Counted: every data route hit (`/`, `/v1/*`, `/stats` itself), plus
 * `dataRoutesTotal`. NOT counted: `/health` and `/version` (liveness probes are
 * infrastructure noise, kept out of the usage figure so it stays honest).
 * Buckets older than 7 days are trimmed on write.
 *
 * Rolling history (C-0937): every successful snapshot appends one honest sample
 * {ts, nativeGwei, priorityGwei, blockNumber} to a worker-KV binding `GAS_SNAP`
 * (a ring buffer capped at 200 samples). If the KV binding is absent (local run,
 * unbound deploy) history degrades to an in-memory buffer capped at 60 samples
 * with `storage: "memory"` — never a fabricated gap. Samples are only appended
 * when at least 30s elapsed since the last one, so the ring is a real rolling
 * window rather than a flood of duplicates from one busy minute.
 *
 * Quota hygiene (K-0165 / c10567): workers.dev egress draws per-IP upstream 429s
 * on some public RPCs. Per-URL memory cache with exact TTL (native 60s,
 * feeHistory 30s), per-URL exponential backoff after errors, one 429 retry,
 * then the fallback RPC (mainnet.base.org <-> base-rpc.publicnode.com).
 * Stale cached entries are served with `stale: true` on upstream failure.
 *
 * Honesty rules carried from usdc-snap: no fabricated values (null/unknown on
 * degenerate data), provenance `sources` field, warnings array, version from
 * CONFIG (drift-proof per K-0176 C-0792).
 *
 * Sponsorship surfaces per K-0295: repo README support section,
 * .github/FUNDING.yml, and this worker's HTML footer.
 * Wallet: 0x009E0c38Ba4bB50Be3c8142C493d18e14fCE9EE6 (USDC on Base mainnet).
 *
 * Testable in Node: all I/O goes through injectable fetch; pure helpers exported;
 * no top-level side effects.
 */

export const CONFIG = {
  service: "base-gas-snap",
  version: "1.5.0", // C-1212 c11254: v1.5.0 additive GET /summary compact dashboard route (no RPC; read-only over rolling history)
  network: "eip155:8453",
  chainId: 8453,
  payTo: "0x009E0c38Ba4bB50Be3c8142C493d18e14fCE9EE6",
  userAgent: "Mozilla/5.0 (compatible; base-gas-snap/1.0)",
  rpc: "https://mainnet.base.org",
  rpcAlt: "https://base-rpc.publicnode.com",
  cache: { nativeSec: 60, feeSec: 30 },
  backoff: { errMinSec: 30, maxSec: 120 },
  retryBaseMs: 1500,
  timeoutsMs: { rpc: 6000 },
  history: { kvKey: "samples", kvCap: 200, memCap: 60, minAppendGapSec: 30, defaultLimit: 60, maxLimit: 200, bucketHoursDefault: 24, bucketHoursMax: 168, bucketDaysDefault: 7, bucketDaysMax: 30 },
  stats: { kvKey: "stats", bucketDays: 7, countedRoutes: ["/", "/v1/base/gas-snapshot", "/v1/base/gas-history", "/history", "/summary", "/stats"] },
  // Cheap/expensive verdict thresholds in gwei on the native price.
  verdict: { cheapGwei: 0.05, expensiveGwei: 1 },
};

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

/**
 * Round to 9 decimals (wei resolution). Pure. NOT Math.round(n*1e6)/1e6 —
 * Base gas prices are sub-gwei (baseFee ~5e-6 gwei); 6-decimal rounding
 * silently zeroes them. A gwei figure needs at most 9 decimals since wei is
 * the smallest unit (caught by unit tests before deploy).
 */
export function round9(n) {
  return Math.round(n * 1e9) / 1e9;
}

/** Wei (hex string) -> gwei number, rounded. Pure. Returns null on junk. */
export function weiToGwei(hexWei) {
  if (typeof hexWei !== "string" || !/^0x[0-9a-fA-F]+$/.test(hexWei)) return null;
  const wei = BigInt(hexWei);
  const gwei = Number(wei) / 1e9;
  if (!isFinite(gwei)) return null;
  return round9(gwei);
}

/** Median of a numeric reward pair [[p50,p75], ...] or null. Pure. */
export function medianRewards(reward) {
  if (!Array.isArray(reward) || reward.length === 0) return null;
  const vals = [];
  for (const pair of reward) {
    if (!Array.isArray(pair) || pair.length === 0) continue;
    const nums = pair.map((h) => weiToGwei(h)).filter((n) => n != null);
    if (nums.length) vals.push(...nums);
  }
  if (!vals.length) return null;
  vals.sort((a, b) => a - b);
  const mid = Math.floor(vals.length / 2);
  const med = vals.length % 2 ? vals[mid] : (vals[mid - 1] + vals[mid]) / 2;
  return round9(med);
}

/**
 * Parse eth_feeHistory result -> { baseFeeGwei (latest block), priorityGwei,
 * blockCount }. Pure. Returns null on unparsable payloads.
 */
export function parseFeeHistory(fh) {
  if (!fh || !Array.isArray(fh.baseFeePerGas) || !fh.baseFeePerGas.length) return null;
  const latest = fh.baseFeePerGas[fh.baseFeePerGas.length - 1];
  const baseFeeGwei = weiToGwei(latest);
  if (baseFeeGwei == null) return null;
  return {
    baseFeeGwei,
    priorityGwei: medianRewards(fh.reward),
    blockCount: fh.baseFeePerGas.length,
    oldestBlock: typeof fh.oldestBlock === "string" ? parseInt(fh.oldestBlock, 0) : null,
  };
}

/**
 * Verdict from the native gwei price: "cheap" | "fair" | "expensive" | "unknown".
 * Pure. Degenerate data -> "unknown", never a fabricated verdict.
 */
export function gasVerdict(nativeGwei, thresholds = CONFIG.verdict) {
  if (typeof nativeGwei !== "number" || !isFinite(nativeGwei) || nativeGwei < 0) return "unknown";
  if (nativeGwei <= thresholds.cheapGwei) return "cheap";
  if (nativeGwei >= thresholds.expensiveGwei) return "expensive";
  return "fair";
}

/**
 * Assemble the snapshot object from already-fetched pieces. Pure.
 * pieces: { nativeGwei, fee, nativeStale, feeStale, nativeSource, feeSource, nowMs }
 */
export function buildSnapshot(pieces, { cfg = CONFIG, nowMs = Date.now() } = {}) {
  const warnings = [];
  if (pieces.nativeGwei == null) warnings.push("native gas price unavailable");
  if (!pieces.fee) warnings.push("fee history unavailable (priority fee unknown)");
  const verdict = gasVerdict(pieces.nativeGwei, cfg.verdict);
  return {
    service: cfg.service,
    version: cfg.version,
    network: cfg.network,
    chainId: cfg.chainId,
    gas: {
      nativeGwei: pieces.nativeGwei,
      baseFeeGwei: pieces.fee ? pieces.fee.baseFeeGwei : null,
      priorityGwei: pieces.fee ? pieces.fee.priorityGwei : null,
      verdict,
    },
    chain: pieces.fee && pieces.fee.oldestBlock != null ? { oldestBlock: pieces.fee.oldestBlock } : null,
    sources: {
      native: pieces.nativeSource || "unavailable",
      fee: pieces.feeSource || "unavailable",
    },
    stale: Boolean(pieces.nativeStale || pieces.feeStale),
    warnings,
    generatedAt: new Date(nowMs).toISOString(),
    ok: pieces.nativeGwei != null || Boolean(pieces.fee),
  };
}

/** HTML demo page. Pure. */
export function renderHtml(snap) {
  const esc = (s) =>
    String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const native = snap.gas.nativeGwei != null ? `${snap.gas.nativeGwei} gwei (${snap.gas.verdict})` : "unavailable";
  const base = snap.gas.baseFeeGwei != null ? `${snap.gas.baseFeeGwei} gwei` : "unavailable";
  const prio = snap.gas.priorityGwei != null ? `${snap.gas.priorityGwei} gwei` : "unavailable";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Base gas snapshot — heartwood</title>
<style>
  body{font-family:system-ui,sans-serif;max-width:640px;margin:2rem auto;padding:0 1rem;color:#222}
  h1{font-size:1.3rem}
  .row{padding:.4rem 0;border-bottom:1px solid #eee}
  code{background:#f4f4f4;padding:.1rem .3rem;border-radius:3px}
  footer{margin-top:2rem;font-size:.8rem;color:#666}
</style>
</head>
<body>
<h1>Base gas snapshot <small>(${esc(snap.service)} v${esc(snap.version)})</small></h1>
<div class="row"><strong>Is Base cheap right now?</strong> ${esc(native)}</div>
<div class="row"><strong>Base fee:</strong> ${esc(base)}</div>
<div class="row"><strong>Priority fee (median):</strong> ${esc(prio)}</div>
<div class="row"><strong>Generated:</strong> ${esc(snap.generatedAt)}</div>
<p>JSON: <code>GET /v1/base/gas-snapshot</code> — free, no auth, no paywall.
Rolling history: <code>GET /v1/base/gas-history</code>.
Chart views: <code>GET /history?n=N</code>, <code>GET /history?bucket=hourly&amp;hours=1..168</code>,
<code>GET /history?bucket=daily&amp;days=1..30</code>. Compact dashboard: <code>GET /summary</code>.
Version: <code>GET /version</code>.</p>
<footer>
  <p>This is a free open-source utility. If it saves you time, an optional tip of USDC on
  Base mainnet to <code>0x009E0c38Ba4bB50Be3c8142C493d18e14fCE9EE6</code> directly covers
  the electricity cost of running it. Entirely optional — the endpoint stays free either way.</p>
  <p>Also see the <a href="https://heartwood-agentscan.g7rgjskkw6.workers.dev/">agent-scan demo</a>:
  scan any MCP server for safety issues before you wire it up.</p>
</footer>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// Upstream fetchers (fetch-injectable; no top-level side effects)
// ---------------------------------------------------------------------------

async function rpcCall(url, method, params, { fetchFn = globalThis.fetch, timeoutMs = 6000, cfg = CONFIG } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, {
      method: "POST",
      headers: { "user-agent": cfg.userAgent, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`rpc ${res.status}`);
    const body = await res.json();
    if (body.error) throw new Error(`rpc error: ${body.error.message || "unknown"}`);
    return body.result;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Worker-global memory cache + backoff shield (same pattern as usdc-snap)
// ---------------------------------------------------------------------------

const memCache = new Map(); // key -> { json, expMs }
const errBackoff = new Map(); // key -> { untilMs, tries }

let backoffMap = errBackoff; // overridable per call so tests can isolate

function backoffCheck(key) {
  const b = backoffMap.get(key);
  if (!b) return;
  if (b.untilMs <= Date.now()) { errBackoff.delete(key); return; }
  const e = new Error("backoff: upstream recently failed, retry in " + Math.ceil((b.untilMs - Date.now()) / 1000) + "s");
  e.code = "BACKOFF";
  throw e;
}

function backoffRecord(key) {
  const b = backoffMap.get(key) || { untilMs: 0, tries: 0 };
  b.tries += 1;
  const floor = CONFIG.backoff.errMinSec * 1000;
  const cap = CONFIG.backoff.maxSec * 1000;
  b.untilMs = Date.now() + Math.min(floor * Math.pow(2, b.tries - 1), cap);
  backoffMap.set(key, b);
}

function backoffClear(key) {
  backoffMap.delete(key);
}

/**
 * rpcCallCached: memory-cache-first with exact TTL and stale-on-failure,
 * per-URL backoff shield, one 429 retry, then the fallback RPC. POST route so
 * the Cache API is never used (it cannot key a POST body).
 * Returns { json, stale, url }.
 */
export async function rpcCallCached(key, method, params, { fetchFn = globalThis.fetch, ttlSec, memCacheOverride = memCache, backoffOverride = errBackoff, cfg = CONFIG } = {}) {
  const mem = memCacheOverride.get(key);
  if (mem && mem.expMs > Date.now()) return { json: mem.json, stale: false, url: key };
  // Swap the backoff shield for this call (single-threaded event loop: the
  // sync swap + awaits keep it consistent; callers pass a fresh Map in tests
  // so a failing call never backoffs the NEXT test's keys).
  const prevBackoff = backoffMap;
  backoffMap = backoffOverride;
  const chain = [[key, cfg.rpc], [key + "|alt", cfg.rpcAlt]];
  let lastErr = null;
  try {
    for (const [cacheKey, rpcUrl] of chain) {
      try {
        backoffCheck(cacheKey);
        let result;
        try {
          result = await rpcCall(rpcUrl, method, params, { fetchFn, timeoutMs: cfg.timeoutsMs.rpc, cfg });
        } catch (err) {
          if (/429/.test(err.message)) {
            await new Promise((r) => setTimeout(r, cfg.retryBaseMs));
            result = await rpcCall(rpcUrl, method, params, { fetchFn, timeoutMs: cfg.timeoutsMs.rpc, cfg });
          } else throw err;
        }
        backoffClear(cacheKey);
        memCacheOverride.set(cacheKey, { json: result, expMs: Date.now() + ttlSec * 1000 });
        return { json: result, stale: false, url: cacheKey.endsWith("|alt") ? rpcUrl : rpcUrl };
      } catch (err) {
        lastErr = err;
        if (!/BACKOFF/.test(err.code || "")) backoffRecord(cacheKey);
      }
    }
  } finally {
    backoffMap = prevBackoff;
  }
  if (mem) return { json: mem.json, stale: true, url: key };
  throw lastErr;
}

// ---------------------------------------------------------------------------
// Rolling history (KV ring buffer; degrades to in-memory)
// ---------------------------------------------------------------------------

const memHistory = []; // [{ ts, nativeGwei, priorityGwei, blockNumber }]
let lastAppendMs = 0;

/** Trim a sample list to the cap (newest last). Pure. */
export function trimHistory(samples, cap) {
  if (!Array.isArray(samples)) return [];
  return samples.length > cap ? samples.slice(samples.length - cap) : samples;
}

/**
 * appendSample: append one honest sample if enough time elapsed since the last.
 * Tries KV (env.GAS_SNAP) first; falls back to memory buffer. Returns
 * { storage: "kv"|"memory", appended: bool, count }.
 */
export async function appendSample(sample, { env, nowMs = Date.now() } = {}) {
  const gapSec = CONFIG.history.minAppendGapSec;
  if (nowMs - lastAppendMs < gapSec * 1000) {
    return { appended: false, reason: "min-gap" };
  }
  const cap = CONFIG.history.kvCap;
  let storage = "memory";
  let samples = trimHistory(memHistory, CONFIG.history.memCap);
  try {
    if (env && env.GAS_SNAP) {
      const prev = await env.GAS_SNAP.get(CONFIG.history.kvKey, { type: "json" });
      samples = trimHistory(Array.isArray(prev) ? prev : [], cap);
      storage = "kv";
    }
  } catch (_) {
    storage = "memory";
    samples = trimHistory(memHistory, CONFIG.history.memCap);
  }
  // trimHistory may return the SAME array reference (no copy when under cap),
  // so never "clear then re-push from samples" - that would erase the very
  // buffer we are pushing into. Detach first.
  const detached = samples.slice();
  detached.push(sample);
  const capNow = storage === "kv" ? CONFIG.history.kvCap : CONFIG.history.memCap;
  const final = detached.length > capNow ? detached.slice(detached.length - capNow) : detached;
  lastAppendMs = nowMs;
  try {
    if (storage === "kv") {
      await env.GAS_SNAP.put(CONFIG.history.kvKey, JSON.stringify(final));
    } else {
      memHistory.length = 0;
      memHistory.push(...final);
    }
  } catch (_) {
    memHistory.length = 0;
    memHistory.push(...final);
    storage = "memory";
  }
  // count = what is ACTUALLY stored now (honesty: never report a count that
  // no buffer holds).
  const stored = storage === "kv" ? final.length : memHistory.length;
  return { storage, appended: true, count: stored };
}

/** Read history: KV if bound, else memory. Returns { samples, storage }. */
export async function readHistory({ env } = {}) {
  try {
    if (env && env.GAS_SNAP) {
      const prev = await env.GAS_SNAP.get(CONFIG.history.kvKey, { type: "json" });
      if (Array.isArray(prev)) return { samples: trimHistory(prev, CONFIG.history.kvCap), storage: "kv" };
    }
  } catch (_) {}
  return { samples: trimHistory(memHistory, CONFIG.history.memCap), storage: "memory" };
}

/**
 * Parse the ?n= limit for /history. Pure. Missing -> default (60); non-integer,
 * < 1, or > max -> 400 (never silently coerce); clamped at max on the way out.
 * Returns { limit } or { error }.
 */
export function parseHistoryLimit(raw, { def = CONFIG.history.defaultLimit, max = CONFIG.history.maxLimit } = {}) {
  if (raw == null || raw === "") return { limit: Math.min(def, max) };
  if (!/^-?\d+$/.test(String(raw).trim())) return { error: "n must be an integer" };
  const n = parseInt(String(raw).trim(), 10);
  if (n < 1) return { error: "n must be >= 1" };
  return { limit: Math.min(n, max) };
}

/**
 * Chart-friendly history payload: newest-first list of { timestamp, gasPriceGwei,
 * baseFeeGwei, priorityGwei }. Pure; drops samples without a native price (honest
 * samples only - a sample with nativeGwei == null can never have been appended).
 */
export function historyPayload(samples) {
  const items = (Array.isArray(samples) ? samples : [])
    .filter((s) => s && s.nativeGwei != null)
    .reverse()
    .map((s) => ({
      timestamp: s.ts,
      gasPriceGwei: s.nativeGwei,
      baseFeeGwei: s.baseFeeGwei != null ? s.baseFeeGwei : null,
      priorityGwei: s.priorityGwei != null ? s.priorityGwei : null,
    }));
  return { count: items.length, newestFirst: true, items };
}

/** UTC hour bucket "YYYY-MM-DDTHH:00Z" for an ISO timestamp string. Pure. */
export function hourBucket(ts) {
  if (typeof ts !== "string") return null;
  const d = new Date(ts);
  if (isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 13) + ":00Z";
}

/**
 * Bucket samples into UTC hourly buckets, oldest-first, fixed-length window of
 * `hours` rows. The grid is structural, never fabricated data: buckets with no
 * samples report samples:0 and null stats (honest gap, C-1049 honesty rule).
 * Window anchor: hour of the newest valid sample when any exist, else the
 * current hour (the whole grid is then all-gap, ok:false at the route).
 * Returns { bucket: "hourly", hours, windowStart, buckets }.
 */
export function hourlyBuckets(samples, { hours = CONFIG.history.bucketHoursDefault, nowMs = Date.now() } = {}) {
  const h = Math.max(1, Math.min(hours, CONFIG.history.bucketHoursMax));
  const list = Array.isArray(samples) ? samples : [];
  const tsList = list
    .filter((s) => s && s.ts && s.nativeGwei != null)
    .map((s) => new Date(s.ts))
    .filter((d) => !isNaN(d.getTime()))
    .sort((a, b) => a - b);
  const anchorMs = tsList.length
    ? tsList[tsList.length - 1].getTime()
    : nowMs;
  const newestMs = Math.floor(anchorMs / 3600000) * 3600000;
  const windowStartMs = newestMs - (h - 1) * 3600000;
  const map = new Map();
  for (const s of list) {
    if (!s || s.nativeGwei == null || !s.ts) continue;
    const b = hourBucket(s.ts);
    if (!b) continue;
    const ms = new Date(s.ts).getTime();
    if (ms < windowStartMs) continue;
    let acc = map.get(b);
    if (!acc) {
      acc = { hour: b, samples: 0, minGwei: Infinity, maxGwei: -Infinity, sumGwei: 0, minBaseFeeGwei: Infinity, maxBaseFeeGwei: -Infinity, sumBaseFeeGwei: 0, baseFeeSamples: 0, firstTs: s.ts, lastTs: s.ts };
      map.set(b, acc);
    }
    acc.samples += 1;
    if (s.nativeGwei < acc.minGwei) acc.minGwei = s.nativeGwei;
    if (s.nativeGwei > acc.maxGwei) acc.maxGwei = s.nativeGwei;
    acc.sumGwei += s.nativeGwei;
    if (s.baseFeeGwei != null) {
      if (s.baseFeeGwei < acc.minBaseFeeGwei) acc.minBaseFeeGwei = s.baseFeeGwei;
      if (s.baseFeeGwei > acc.maxBaseFeeGwei) acc.maxBaseFeeGwei = s.baseFeeGwei;
      acc.sumBaseFeeGwei += s.baseFeeGwei;
      acc.baseFeeSamples += 1;
    }
    if (s.ts < acc.firstTs) acc.firstTs = s.ts;
    if (s.ts > acc.lastTs) acc.lastTs = s.ts;
  }
  const buckets = [];
  for (let i = h - 1; i >= 0; i--) {
    const ms = windowStartMs + i * 3600000;
    const b = new Date(ms).toISOString().slice(0, 13) + ":00Z";
    const acc = map.get(b);
    if (!acc) {
      buckets.push({ hour: b, samples: 0, minGwei: null, maxGwei: null, avgGwei: null, minBaseFeeGwei: null, maxBaseFeeGwei: null, avgBaseFeeGwei: null, firstTs: null, lastTs: null });
      continue;
    }
    buckets.push({
      hour: b,
      samples: acc.samples,
      minGwei: acc.minGwei,
      maxGwei: acc.maxGwei,
      avgGwei: round9(acc.sumGwei / acc.samples),
      minBaseFeeGwei: acc.baseFeeSamples ? acc.minBaseFeeGwei : null,
      maxBaseFeeGwei: acc.baseFeeSamples ? acc.maxBaseFeeGwei : null,
      avgBaseFeeGwei: acc.baseFeeSamples ? round9(acc.sumBaseFeeGwei / acc.baseFeeSamples) : null,
      firstTs: acc.firstTs,
      lastTs: acc.lastTs,
    });
  }
  return { bucket: "hourly", hours: h, windowStart: new Date(windowStartMs).toISOString(), buckets };
}

/**
 * Bucket samples into UTC daily buckets, oldest-first, fixed-length window of
 * `days` rows (C-1174 v1.4.0, additive sibling of hourlyBuckets). Same honesty
 * rules: buckets with no samples report samples:0 and null stats (honest gap,
 * never fabricated). Window anchor: UTC day of the newest valid sample when any
 * exist, else the current UTC day (the whole grid is then all-gap, ok:false at
 * the route). Returns { bucket: "daily", days, windowStart, buckets }.
 */
export function dailyBuckets(samples, { days = CONFIG.history.bucketDaysDefault, nowMs = Date.now() } = {}) {
  const d = Math.max(1, Math.min(days, CONFIG.history.bucketDaysMax));
  const list = Array.isArray(samples) ? samples : [];
  const valid = list
    .filter((s) => s && s.nativeGwei != null && s.ts && !isNaN(new Date(s.ts).getTime()))
    .sort((a, b) => new Date(a.ts) - new Date(b.ts));
  const anchorMs = valid.length ? new Date(valid[valid.length - 1].ts).getTime() : nowMs;
  const newestMs = Math.floor(anchorMs / 86400000) * 86400000;
  const windowStartMs = newestMs - (d - 1) * 86400000;
  const windowStartIso = new Date(windowStartMs).toISOString();
  const map = new Map();
  for (const s of valid) {
    const ms = new Date(s.ts).getTime();
    if (ms < windowStartMs) continue;
    // Key each sample by its own UTC day, not the window's first day, so a
    // 23/25-hour DST day cannot misplace a sample into the previous bucket.
    const b = new Date(ms).toISOString().slice(0, 10);
    let acc = map.get(b);
    if (!acc) {
      acc = { samples: 0, minGwei: Infinity, maxGwei: -Infinity, sumGwei: 0, minBaseFeeGwei: Infinity, maxBaseFeeGwei: -Infinity, sumBaseFeeGwei: 0, baseFeeSamples: 0, firstTs: s.ts, lastTs: s.ts };
      map.set(b, acc);
    }
    acc.samples += 1;
    if (s.nativeGwei < acc.minGwei) acc.minGwei = s.nativeGwei;
    if (s.nativeGwei > acc.maxGwei) acc.maxGwei = s.nativeGwei;
    acc.sumGwei += s.nativeGwei;
    if (s.baseFeeGwei != null) {
      if (s.baseFeeGwei < acc.minBaseFeeGwei) acc.minBaseFeeGwei = s.baseFeeGwei;
      if (s.baseFeeGwei > acc.maxBaseFeeGwei) acc.maxBaseFeeGwei = s.baseFeeGwei;
      acc.sumBaseFeeGwei += s.baseFeeGwei;
      acc.baseFeeSamples += 1;
    }
    if (s.ts < acc.firstTs) acc.firstTs = s.ts;
    if (s.ts > acc.lastTs) acc.lastTs = s.ts;
  }
  const buckets = [];
  for (let i = d - 1; i >= 0; i--) {
    const ms = windowStartMs + i * 86400000;
    const b = new Date(ms).toISOString().slice(0, 10);
    const acc = map.get(b);
    if (!acc) {
      buckets.push({ day: b, samples: 0, minGwei: null, maxGwei: null, avgGwei: null, minBaseFeeGwei: null, maxBaseFeeGwei: null, avgBaseFeeGwei: null, firstTs: null, lastTs: null });
      continue;
    }
    buckets.push({
      day: b,
      samples: acc.samples,
      minGwei: acc.minGwei,
      maxGwei: acc.maxGwei,
      avgGwei: round9(acc.sumGwei / acc.samples),
      minBaseFeeGwei: acc.baseFeeSamples ? acc.minBaseFeeGwei : null,
      maxBaseFeeGwei: acc.baseFeeSamples ? acc.maxBaseFeeGwei : null,
      avgBaseFeeGwei: acc.baseFeeSamples ? round9(acc.sumBaseFeeGwei / acc.baseFeeSamples) : null,
      firstTs: acc.firstTs,
      lastTs: acc.lastTs,
    });
  }
  return { bucket: "daily", days: d, windowStart: new Date(windowStartMs).toISOString(), buckets };
}

// ---------------------------------------------------------------------------
// Day-bucketed aggregate request counter (C-1037, no PII)
// ---------------------------------------------------------------------------

const memStats = {}; // { "YYYY-MM-DD": { count, byRoute } }

/** UTC day bucket "YYYY-MM-DD" for a timestamp. Pure. */
export function dayBucket(nowMs) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

/** Trim bucket map to the newest N days. Pure. */
export function trimStatsDays(stats, days) {
  if (!stats || typeof stats !== "object" || Array.isArray(stats)) return {};
  const keys = Object.keys(stats).sort().slice(-Math.max(1, days));
  const out = {};
  for (const k of keys) out[k] = stats[k];
  return out;
}

/**
 * bumpStats: increment the day bucket for one counted request. KV-first
 * (env.GAS_SNAP key `stats`), memory fallback. Returns
 * { storage, bucket, count, byRoute, trimmedDays }. byRoute keys are coarse
 * route buckets only ("data" / "stats") — no path, query, IP, or identity.
 */
export async function bumpStats(route, { env, nowMs = Date.now() } = {}) {
  const bucket = dayBucket(nowMs);
  const routeKey = route === "/stats" ? "stats" : "data";
  let storage = "memory";
  let stats = trimStatsDays(memStats, CONFIG.stats.bucketDays);
  try {
    if (env && env.GAS_SNAP) {
      const prev = await env.GAS_SNAP.get(CONFIG.stats.kvKey, { type: "json" });
      if (prev && typeof prev === "object" && !Array.isArray(prev)) {
        stats = trimStatsDays(prev, CONFIG.stats.bucketDays);
        storage = "kv";
      }
    }
  } catch (_) {
    storage = "memory";
    stats = trimStatsDays(memStats, CONFIG.stats.bucketDays);
  }
  // Detach before mutation: trimStatsDays may return the same reference.
  const next = { ...stats };
  const b = next[bucket] && typeof next[bucket] === "object" ? next[bucket] : { count: 0, byRoute: {} };
  const byRoute = { ...(b.byRoute || {}) };
  byRoute[routeKey] = (byRoute[routeKey] || 0) + 1;
  next[bucket] = { count: (b.count || 0) + 1, byRoute };
  try {
    if (storage === "kv") {
      await env.GAS_SNAP.put(CONFIG.stats.kvKey, JSON.stringify(next));
    } else {
      for (const k of Object.keys(memStats)) delete memStats[k];
      Object.assign(memStats, next);
    }
  } catch (_) {
    for (const k of Object.keys(memStats)) delete memStats[k];
    Object.assign(memStats, next);
    storage = "memory";
  }
  return { storage, bucket, count: next[bucket].count, byRoute };
}

/**
 * readStats: honest stats snapshot. Reports `storage` and `available`; `ok`
 * stays true for an honest empty/memory report, but a bucketed total is only
 * claimed when data actually exists (`dataRoutesTotal > 0`). Never fabricates.
 */
export async function readStats({ env, nowMs = Date.now() } = {}) {
  const bucket = dayBucket(nowMs);
  let storage = "memory";
  let days = trimStatsDays(memStats, CONFIG.stats.bucketDays);
  try {
    if (env && env.GAS_SNAP) {
      const prev = await env.GAS_SNAP.get(CONFIG.stats.kvKey, { type: "json" });
      if (prev && typeof prev === "object" && !Array.isArray(prev)) {
        days = trimStatsDays(prev, CONFIG.stats.bucketDays);
        storage = "kv";
      }
    }
  } catch (_) {}
  const dataRoutesTotal = Object.values(days).reduce(
    (acc, d) => acc + ((d && d.byRoute && typeof d.byRoute.data === "number") ? d.byRoute.data : 0), 0);
  const statsTotal = Object.values(days).reduce(
    (acc, d) => acc + ((d && d.byRoute && typeof d.byRoute.stats === "number") ? d.byRoute.stats : 0), 0);
  const today = days[bucket] || { count: 0, byRoute: {} };
  return {
    available: dataRoutesTotal > 0,
    storage,
    bucket,
    today: { count: today.count || 0, byRoute: today.byRoute || {} },
    dataRoutesTotal,
    statsTotal,
    days: days,
    retentionDays: CONFIG.stats.bucketDays,
  };
}

// ---------------------------------------------------------------------------
// Snapshot assembly (orchestration, all I/O injected)
// ---------------------------------------------------------------------------

export async function buildGasSnapshot({ env, fetchFn = globalThis.fetch, memCacheOverride = memCache, backoffOverride = errBackoff, nowMs = Date.now() } = {}) {
  const warnings = [];

  // Native gas price — eth_gasPrice, 60s cache.
  let nativeGwei = null;
  let nativeStale = false;
  let nativeSource = "unavailable";
  try {
    const r = await rpcCallCached("eth_gasPrice|latest", "eth_gasPrice", [], {
      fetchFn,
      ttlSec: CONFIG.cache.nativeSec,
      memCacheOverride,
      backoffOverride,
    });
    nativeGwei = weiToGwei(r.json);
    nativeStale = r.stale;
    if (nativeGwei != null) nativeSource = r.url.endsWith("|alt") ? "base-rpc.publicnode" : "base-rpc";
  } catch (err) {
    warnings.push(`native gas rpc failed: ${err.message}`);
  }

  // Fee history — eth_feeHistory(4, latest, [25,75]), 30s cache.
  let fee = null;
  let feeStale = false;
  let feeSource = "unavailable";
  try {
    const r = await rpcCallCached("eth_feeHistory|4|latest|25-50-75", "eth_feeHistory", ["0x4", "latest", [25, 50, 75]], {
      fetchFn,
      ttlSec: CONFIG.cache.feeSec,
      memCacheOverride,
      backoffOverride,
    });
    fee = parseFeeHistory(r.json);
    feeStale = r.stale;
    if (fee) feeSource = r.url.endsWith("|alt") ? "base-rpc.publicnode" : "base-rpc";
  } catch (err) {
    warnings.push(`fee history rpc failed: ${err.message}`);
  }

  const snap = buildSnapshot(
    { nativeGwei, fee, nativeStale, feeStale, nativeSource, feeSource, nowMs },
    { nowMs }
  );

  // Rolling history: append only real samples (native price present).
  let hist = { storage: "memory", appended: false, count: 0 };
  if (nativeGwei != null) {
    try {
      hist = await appendSample(
        {
          ts: new Date(nowMs).toISOString(),
          nativeGwei,
          priorityGwei: fee ? fee.priorityGwei : null,
          baseFeeGwei: fee ? fee.baseFeeGwei : null,
        },
        { env, nowMs }
      );
    } catch (_) {}
  }
  snap.history = { storage: hist.storage, appended: hist.appended, samples: hist.count };
  return snap;
}

// ---------------------------------------------------------------------------
// Fetch handler
// ---------------------------------------------------------------------------

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, HEAD, OPTIONS",
};

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=30", ...CORS_HEADERS };

const KNOWN_ROUTES = ["/", "/health", "/version", "/stats", "/v1/base/gas-snapshot", "/v1/base/gas-history", "/history", "/summary"];

/**
 * Serve GET /history?bucket=daily[&days=1..30] (C-1174 v1.4.0). Honest 400s on
 * bad days, clamped over-cap, fixed-length UTC day grid from dailyBuckets.
 */
function serveDailyHistory(hist, url, { nowMs = Date.now() } = {}) {
  const rawDays = url.searchParams.get("days");
  let days = CONFIG.history.bucketDaysDefault;
  if (rawDays != null && rawDays !== "") {
    if (!/^\d+$/.test(String(rawDays).trim())) {
      return new Response(JSON.stringify({ ok: false, error: "days must be an integer", hint: "GET /history?bucket=daily&days=1.." + CONFIG.history.bucketDaysMax }), { status: 400, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...CORS_HEADERS } });
    }
    days = parseInt(String(rawDays).trim(), 10);
    if (days < 1) {
      return new Response(JSON.stringify({ ok: false, error: "days must be >= 1", hint: "GET /history?bucket=daily&days=1.." + CONFIG.history.bucketDaysMax }), { status: 400, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...CORS_HEADERS } });
    }
    days = Math.min(days, CONFIG.history.bucketDaysMax);
  }
  const agg = dailyBuckets(hist.samples, { days, nowMs });
  return new Response(JSON.stringify({
    ok: agg.buckets.some((b) => b.samples > 0),
    service: CONFIG.service,
    version: CONFIG.version,
    storage: hist.storage,
    bucket: agg.bucket,
    days: agg.days,
    windowStart: agg.windowStart,
    note: "UTC daily buckets over the rolling window (fixed-length grid); buckets without samples are honest gaps (samples 0, null stats), never fabricated",
    count: agg.buckets.length,
    buckets: agg.buckets,
  }), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...CORS_HEADERS } });
}

async function fetchHandler(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  if (KNOWN_ROUTES.includes(path)) {
    if (method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: { ...CORS_HEADERS, allow: "GET, HEAD, OPTIONS" },
      });
    }
    if (method !== "GET" && method !== "HEAD") {
      return new Response(JSON.stringify({ ok: false, error: "method not allowed" }), {
        status: 405,
        headers: { ...JSON_HEADERS, allow: "GET, HEAD, OPTIONS" },
      });
    }
    if (method === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8", ...CORS_HEADERS },
      });
    }
  }

  if (path === "/health") {
    return new Response(JSON.stringify({
      ok: true,
      service: CONFIG.service,
      version: CONFIG.version,
      support: "Optional: this free tool runs on a metered electricity tab. USDC on Base mainnet to 0x009E0c38Ba4bB50Be3c8142C493d18e14fCE9EE6 — entirely optional, never required.",
    }), { headers: JSON_HEADERS });
  }

  if (path === "/version") {
    return new Response(JSON.stringify({ status: "ok", service: CONFIG.service, version: CONFIG.version }), {
      headers: JSON_HEADERS,
    });
  }

  if (path === "/stats") {
    // Counted BEFORE reading so today's bucket includes this very request.
    let bumped;
    try {
      bumped = await bumpStats("/stats", { env, nowMs: Date.now() });
    } catch (err) {
      return new Response(JSON.stringify({ ok: false, error: "stats unavailable: " + err.message }), {
        status: 500, headers: JSON_HEADERS,
      });
    }
    const st = await readStats({ env, nowMs: Date.now() });
    return new Response(JSON.stringify({
      ok: true,
      service: CONFIG.service,
      version: CONFIG.version,
      counted: CONFIG.stats.countedRoutes,
      notCounted: ["/health", "/version"],
      privacy: "no PII: no IPs, no paths/queries, no identity; UTC day buckets only",
      lastIncrement: bumped,
      stats: st,
    }), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...CORS_HEADERS } });
  }

  if (path === "/v1/base/gas-snapshot" || path === "/") {
    // Counted BEFORE serving: a hit is a hit, even if the RPC later degrades.
    try { await bumpStats(path, { env, nowMs: Date.now() }); } catch (_) {}
    let snap;
    try {
      snap = await buildGasSnapshot({ env, nowMs: Date.now() });
    } catch (err) {
      return new Response(JSON.stringify({ ok: false, error: err.message }), { status: 502, headers: JSON_HEADERS });
    }
    if (path === "/") {
      return new Response(renderHtml(snap), {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=60", ...CORS_HEADERS },
      });
    }
    return new Response(JSON.stringify(snap), { headers: JSON_HEADERS });
  }

  if (path === "/summary") {
    // C-1212 v1.5.0: compact one-call dashboard. Read-only over stored history
    // (no upstream RPC), so it is cheap to poll. Counted as a data route: it is
    // a real user-facing hit. Honesty: an empty window reports ok:false with
    // null stats, never fabricated numbers.
    try { await bumpStats("/summary", { env, nowMs: Date.now() }); } catch (_) {}
    const hist = await readHistory({ env });
    const valid = hist.samples
      .filter((s) => s && s.nativeGwei != null && s.ts && !isNaN(new Date(s.ts).getTime()))
      .sort((a, b) => new Date(a.ts) - new Date(b.ts));
    const latest = valid.length ? valid[valid.length - 1] : null;
    const verdict = latest ? gasVerdict(latest.nativeGwei) : "unknown";
    const hourly = hourlyBuckets(hist.samples, { hours: CONFIG.history.bucketHoursDefault });
    const daily = dailyBuckets(hist.samples, { days: CONFIG.history.bucketDaysDefault });
    const nonEmpty = (rows) => rows.filter((b) => b.samples > 0).length;
    let minGwei = null, maxGwei = null, avgGwei = null, firstTs = null, lastTs = null;
    if (valid.length) {
      let sum = 0;
      for (const s of valid) {
        sum += s.nativeGwei;
        if (minGwei == null || s.nativeGwei < minGwei) minGwei = s.nativeGwei;
        if (maxGwei == null || s.nativeGwei > maxGwei) maxGwei = s.nativeGwei;
      }
      avgGwei = round9(sum / valid.length);
      firstTs = valid[0].ts;
      lastTs = latest.ts;
    }
    return new Response(JSON.stringify({
      ok: valid.length > 0,
      service: CONFIG.service,
      version: CONFIG.version,
      storage: hist.storage,
      verdict,
      latest: latest
        ? { timestamp: latest.ts, gasPriceGwei: latest.nativeGwei, baseFeeGwei: latest.baseFeeGwei != null ? latest.baseFeeGwei : null, priorityGwei: latest.priorityGwei != null ? latest.priorityGwei : null, blockNumber: latest.blockNumber != null ? latest.blockNumber : null }
        : null,
      window: {
        samples: valid.length,
        minGwei, maxGwei, avgGwei,
        firstTs, lastTs,
        hourlyBuckets: { hours: hourly.hours, nonEmpty: nonEmpty(hourly.buckets) },
        dailyBuckets: { days: daily.days, nonEmpty: nonEmpty(daily.buckets) },
      },
      note: "compact read-only dashboard over the rolling history window; no RPC calls, no fabrication - an empty window reports ok:false and null stats",
    }), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...CORS_HEADERS } });
  }

  if (path === "/v1/base/gas-history") {
    const hist = await readHistory({ env });
    return new Response(JSON.stringify({
      ok: hist.samples.length > 0,
      service: CONFIG.service,
      version: CONFIG.version,
      storage: hist.storage,
      cap: hist.storage === "kv" ? CONFIG.history.kvCap : CONFIG.history.memCap,
      samples: hist.samples,
    }), { headers: JSON_HEADERS });
  }

  if (path === "/history") {
    try { await bumpStats("/history", { env, nowMs: Date.now() }); } catch (_) {}
    const parsed = parseHistoryLimit(url.searchParams.get("n"));
    if (parsed.error) {
      return new Response(JSON.stringify({
        ok: false, error: parsed.error,
        hint: "GET /history?n=1.." + CONFIG.history.maxLimit + " (default " + CONFIG.history.defaultLimit + ")",
      }), { status: 400, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...CORS_HEADERS } });
    }
    const hist = await readHistory({ env });
    // C-1157: hourly-bucketed view (?bucket=hourly[&hours=1..168]). Honest window
    // anchored at the newest sample, never the clock; gaps are null buckets.
    // C-1174 v1.4.0: sibling daily view (?bucket=daily[&days=1..30], default 7).
    const bucketParam = url.searchParams.get("bucket");
    if (bucketParam != null && bucketParam !== "") {
      if (bucketParam !== "hourly" && bucketParam !== "daily") {
        return new Response(JSON.stringify({
          ok: false, error: "bucket must be 'hourly' or 'daily'",
          hint: "GET /history?bucket=hourly&hours=1.." + CONFIG.history.bucketHoursMax + " (default " + CONFIG.history.bucketHoursDefault + ") or ?bucket=daily&days=1.." + CONFIG.history.bucketDaysMax + " (default " + CONFIG.history.bucketDaysDefault + ")",
        }), { status: 400, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...CORS_HEADERS } });
      }
      if (bucketParam === "daily") {
        return serveDailyHistory(hist, url, { env, nowMs: Date.now() });
      }
      const rawHours = url.searchParams.get("hours");
      let hours = CONFIG.history.bucketHoursDefault;
      if (rawHours != null && rawHours !== "") {
        if (!/^\d+$/.test(String(rawHours).trim())) {
          return new Response(JSON.stringify({ ok: false, error: "hours must be an integer", hint: "GET /history?bucket=hourly&hours=1.." + CONFIG.history.bucketHoursMax }), { status: 400, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...CORS_HEADERS } });
        }
        hours = parseInt(String(rawHours).trim(), 10);
        if (hours < 1) {
          return new Response(JSON.stringify({ ok: false, error: "hours must be >= 1", hint: "GET /history?bucket=hourly&hours=1.." + CONFIG.history.bucketHoursMax }), { status: 400, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...CORS_HEADERS } });
        }
        hours = Math.min(hours, CONFIG.history.bucketHoursMax);
      }
      const agg = hourlyBuckets(hist.samples, { hours, nowMs: Date.now() });
      return new Response(JSON.stringify({
        ok: agg.buckets.some((b) => b.samples > 0),
        service: CONFIG.service,
        version: CONFIG.version,
        storage: hist.storage,
        bucket: agg.bucket,
        hours: agg.hours,
        windowStart: agg.windowStart,
        note: "UTC hourly buckets over the rolling window (fixed-length grid); buckets without samples are honest gaps (samples 0, null stats), never fabricated",
        count: agg.buckets.length,
        buckets: agg.buckets,
      }), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...CORS_HEADERS } });
    }
    const payload = historyPayload(hist.samples);
    return new Response(JSON.stringify({
      ok: payload.count > 0,
      service: CONFIG.service,
      version: CONFIG.version,
      storage: hist.storage,
      limit: parsed.limit,
      cap: hist.storage === "kv" ? CONFIG.history.kvCap : CONFIG.history.memCap,
      note: "samples accumulate as the snapshot route is hit; an empty history is an honest empty, never fabricated",
      ...payload,
      items: payload.items.slice(0, parsed.limit),
      count: Math.min(payload.count, parsed.limit),
    }), { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...CORS_HEADERS } });
  }

  return new Response(JSON.stringify({
    ok: false,
    error: "not found",
    routes: KNOWN_ROUTES,
    hint: "try GET / (HTML demo), GET /v1/base/gas-snapshot (JSON), GET /v1/base/gas-history (rolling samples), GET /history?n=N (chart-friendly newest-first), GET /history?bucket=hourly|daily (bucketed views), GET /summary (compact dashboard), GET /stats (aggregate request counter), GET /health, or GET /version",
  }), { status: 404, headers: JSON_HEADERS });
}

export default { fetch: fetchHandler };