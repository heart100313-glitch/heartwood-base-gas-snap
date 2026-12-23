// Node tests for base-gas-snap (pure helpers + injected-fetch handler).
// Version pin comes from CONFIG (drift-proof per K-0176 C-0792).
import assert from "node:assert";
import gasWorker, { CONFIG, round9, weiToGwei, medianRewards, parseFeeHistory, gasVerdict, buildSnapshot, trimHistory, appendSample, readHistory, buildGasSnapshot, renderHtml, dayBucket, trimStatsDays, bumpStats, readStats, parseHistoryLimit, historyPayload, hourBucket, hourlyBuckets, dailyBuckets } from "./index.js";
const fetchHandler = (...a) => gasWorker.fetch(...a);

let pass = 0;
const t = (name, fn) => fn().then(() => { pass++; console.log("ok", name); }, (e) => { console.error("FAIL", name, e.message); process.exitCode = 1; });

// ---- weiToGwei ----
await t("weiToGwei basic", async () => {
  assert.equal(weiToGwei("0x5b8d80"), 0.006); // 6000000 wei = 0.006 gwei
  assert.equal(weiToGwei("0x12a05f200"), 5); // 5000000000 wei = 5 gwei (0x12a05f200)
  assert.equal(weiToGwei("0x0"), 0);
  assert.equal(weiToGwei("0x2"), 2e-9); // sub-gwei: NOT rounded to zero (wei resolution)
});

await t("weiToGwei junk", async () => {
  assert.equal(weiToGwei("123"), null);
  assert.equal(weiToGwei(null), null);
  assert.equal(weiToGwei("0xzz"), null);
});

// ---- medianRewards ----
await t("medianRewards basic", async () => {
  // 1 gwei = 0x3b9aca00; use round hex multiples: 1,2,4,8 gwei -> median 3
  const med = medianRewards([["0x3b9aca00", "0x77359400"], ["0xee6b2800", "0x1dcd65000"]]); // 1,2,4,8 gwei
  assert.equal(med, 3);
});
await t("medianRewards 3-percentile rows", async () => {
  // Real Base shape: percentiles in wei. Pool all, median (0,2,3,4,6,8 gwei -> 3.5).
  const g = (n) => "0x" + (n * 0x3b9aca00).toString(16); // n gwei as hex
  const med = medianRewards([[g(0), g(2), g(3)], [g(4), g(6), g(8)]]); // 0,2,3,4,6,8 -> 3.5
  assert.equal(med, 3.5);
});
await t("medianRewards empty/junk", async () => {
  assert.equal(medianRewards([]), null);
  assert.equal(medianRewards(null), null);
  assert.equal(medianRewards([[]]), null);
});

// ---- parseFeeHistory ----
await t("parseFeeHistory basic", async () => {
  const fh = {
    baseFeePerGas: ["0x3b9aca00", "0x3b9aca00", "0x3b9aca00"], // 1 gwei each
    reward: [["0x3b9aca00", "0x77359400", "0xee6b2800"]], // gwei 1,2,4 -> median 2
    oldestBlock: "0x10",
  };
  const p = parseFeeHistory(fh);
  assert.equal(p.baseFeeGwei, 1);
  assert.equal(p.priorityGwei, 2);
  assert.equal(p.blockCount, 3);
  assert.equal(p.oldestBlock, 16);
});
await t("parseFeeHistory junk", async () => {
  assert.equal(parseFeeHistory(null), null);
  assert.equal(parseFeeHistory({}), null);
  assert.equal(parseFeeHistory({ baseFeePerGas: [] }), null);
});

// ---- gasVerdict ----
await t("gasVerdict thresholds", async () => {
  assert.equal(gasVerdict(0.01), "cheap");
  assert.equal(gasVerdict(CONFIG.verdict.cheapGwei), "cheap");
  assert.equal(gasVerdict(0.5), "fair");
  assert.equal(gasVerdict(CONFIG.verdict.expensiveGwei), "expensive");
  assert.equal(gasVerdict(null), "unknown");
  assert.equal(gasVerdict(-1), "unknown");
});

// ---- buildSnapshot ----
await t("buildSnapshot honest + verdict", async () => {
  const snap = buildSnapshot({
    nativeGwei: 0.02,
    fee: { baseFeeGwei: 0.01, priorityGwei: 1.5, blockCount: 4, oldestBlock: 4600000 },
    nativeSource: "base-rpc",
    feeSource: "base-rpc",
    nowMs: 1735000000000,
  }, { nowMs: 1735000000000 });
  assert.equal(snap.gas.verdict, "cheap");
  assert.equal(snap.ok, true);
  assert.equal(snap.warnings.length, 0);
  assert.equal(snap.stale, false);
  assert.equal(snap.generatedAt, new Date(1735000000000).toISOString());
});
await t("buildSnapshot degrades honestly", async () => {
  const snap = buildSnapshot({ nativeGwei: null, fee: null, nowMs: 1735000000000 }, { nowMs: 1735000000000 });
  assert.equal(snap.gas.verdict, "unknown");
  assert.equal(snap.ok, false);
  assert.ok(snap.warnings.length >= 2);
  assert.equal(snap.sources.native, "unavailable");
});

// ---- trimHistory ----
await t("trimHistory caps", async () => {
  const arr = Array.from({ length: 10 }, (_, i) => i);
  assert.equal(trimHistory(arr, 3).length, 3);
  assert.equal(trimHistory(arr, 3)[2], 9);
  assert.deepEqual(trimHistory(null, 5), []);
});

// ---- appendSample / readHistory with fake KV ----
function fakeKv(initial) {
  // Key-aware fake (real KV is key-aware): initial may be a map of key -> value.
  let data = initial;
  return {
    async get(k) {
      if (data && typeof data === "object" && !Array.isArray(data) && k in data) return data[k];
      if (k === "samples" && Array.isArray(initial)) return initial; // legacy shape: initial IS the samples array
      return data;
    },
    async put(k, v) {
      const parsed = JSON.parse(v);
      if (data && typeof data === "object" && !Array.isArray(data)) data[k] = parsed;
      else data = parsed;
    },
  };
}

await t("appendSample kv ring + cap", async () => {
  const kv = fakeKv(Array.from({ length: 199 }, (_, i) => ({ ts: String(i) })));
  const env = { GAS_SNAP: kv };
  const r1 = await appendSample({ ts: "a", nativeGwei: 1 }, { env, nowMs: 1e12 });
  assert.equal(r1.appended, true);
  assert.equal(r1.storage, "kv");
  assert.equal(r1.count, 200); // 199 + 1, capped
  const r2 = await appendSample({ ts: "b" }, { env, nowMs: 1e12 + 5000 });
  assert.equal(r2.appended, false); // min-gap 30s
  const r3 = await appendSample({ ts: "c" }, { env, nowMs: 1e12 + 31000 });
  assert.equal(r3.appended, true);
});

await t("appendSample memory fallback", async () => {
  const before = (await readHistory({ env: {} })).samples.length;
  const r = await appendSample({ ts: "m", nativeGwei: 2 }, { env: {}, nowMs: Date.now() + 60000 });
  assert.equal(r.storage, "memory");
  assert.equal(r.appended, true);
  const hist = await readHistory({ env: {} });
  assert.equal(hist.storage, "memory");
  assert.equal(hist.samples.length, before + 1);
});

await t("readHistory kv", async () => {
  const env = { GAS_SNAP: fakeKv([{ ts: "x" }, { ts: "y" }]) };
  const hist = await readHistory({ env });
  assert.equal(hist.storage, "kv");
  assert.equal(hist.samples.length, 2);
});

// ---- handler route tests ----
function rpcFetch(responses) {
  // responses: array of result payloads served in order
  let i = 0;
  return async (url, init) => {
    const result = responses[Math.min(i, responses.length - 1)];
    i++;
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
}

await t("handler /version deterministic", async () => {
  const res = await fetchHandler(new Request("https://x.dev/version"), {}, {});
  const j = await res.json();
  assert.equal(j.status, "ok");
  assert.equal(j.service, CONFIG.service);
  assert.equal(j.version, CONFIG.version);
});

await t("handler /health carries support note", async () => {
  const res = await fetchHandler(new Request("https://x.dev/health"), {}, {});
  const j = await res.json();
  assert.ok(j.support.includes(CONFIG.payTo));
});

await t("handler 405 on POST to known route", async () => {
  const res = await fetchHandler(new Request("https://x.dev/v1/base/gas-snapshot", { method: "POST" }), {}, {});
  assert.equal(res.status, 405);
});

await t("handler OPTIONS preflight", async () => {
  const res = await fetchHandler(new Request("https://x.dev/v1/base/gas-history", { method: "OPTIONS" }), {}, {});
  assert.equal(res.status, 204);
});

await t("handler 404 lists routes", async () => {
  const res = await fetchHandler(new Request("https://x.dev/nope"), {}, {});
  assert.equal(res.status, 404);
  const j = await res.json();
  assert.ok(Array.isArray(j.routes));
  assert.ok(j.routes.includes("/v1/base/gas-snapshot"));
});

await t("buildGasSnapshot graceful degradation when rpcs fail", async () => {
  const failingFetch = async () => new Response(JSON.stringify({ error: "boom" }), { status: 200, headers: { "content-type": "application/json" } });
  const snap = await buildGasSnapshot({ fetchFn: failingFetch, memCacheOverride: new Map(), backoffOverride: new Map(), nowMs: Date.now() + 100000 });
  assert.equal(snap.ok, false);
  assert.equal(snap.gas.verdict, "unknown");
  assert.ok(snap.warnings.length >= 2);
  assert.equal(snap.history.appended, false);
});

await t("buildGasSnapshot serves real data via injected fetch", async () => {
  const mem = new Map();
  const fetchFn = rpcFetch(["0x12a05f200", { baseFeePerGas: ["0x3b9aca00"], reward: [["0x3b9aca00", "0x77359400", "0xee6b2800"]], oldestBlock: "0x10" }]);
  const snap = await buildGasSnapshot({ fetchFn, memCacheOverride: mem, backoffOverride: new Map(), env: {}, nowMs: Date.now() + 100000 });
    assert.equal(snap.ok, true, "ok should be true: " + JSON.stringify(snap));
  assert.equal(snap.gas.nativeGwei, 5, "native: " + snap.gas.nativeGwei);
  assert.equal(snap.gas.baseFeeGwei, 1, "base: " + snap.gas.baseFeeGwei);
  assert.equal(snap.gas.priorityGwei, 2, "prio: " + snap.gas.priorityGwei);
  assert.equal(snap.gas.nativeGwei, 5); // 0x12a05f200 = 5000000000 wei
  assert.equal(snap.gas.baseFeeGwei, 1);
  assert.equal(snap.gas.priorityGwei, 2);
  assert.equal(snap.gas.verdict, "expensive"); // 5 gwei >= CONFIG.verdict.expensiveGwei
  assert.equal(snap.history.appended, true);
  assert.equal(snap.history.storage, "memory");
});

await t("renderHtml includes funding wallet + verdict", async () => {
  const html = renderHtml({
    service: CONFIG.service, version: CONFIG.version,
    gas: { nativeGwei: 0.5, baseFeeGwei: 0.1, priorityGwei: 2, verdict: "fair" },
    generatedAt: "2024-12-23T00:00:00.000Z",
  });
  assert.ok(html.includes(CONFIG.payTo));
  assert.ok(html.includes("fair"));
  assert.ok(html.includes("gas-history"));
});

// ---- dayBucket / trimStatsDays (pure) ----
await t("dayBucket UTC day", async () => {
  assert.equal(dayBucket(Date.UTC(2026, 11, 23, 13, 45, 0)), "2026-12-23");
  assert.equal(dayBucket(0), "1970-01-01");
});
await t("trimStatsDays keeps newest N", async () => {
  const days = { "2026-12-17": { count: 1 }, "2026-12-18": { count: 2 }, "2026-12-19": { count: 3 }, "2026-12-20": { count: 4 } };
  const trimmed = trimStatsDays(days, 2);
  assert.deepEqual(Object.keys(trimmed), ["2026-12-19", "2026-12-20"]);
  assert.deepEqual(trimStatsDays(null, 3), {});
  assert.deepEqual(trimStatsDays([1, 2], 3), {});
});

// ---- bumpStats / readStats with fake KV ----
await t("bumpStats kv accumulate + route buckets", async () => {
  const kv = fakeKv({ "2026-12-23": { count: 5, byRoute: { data: 4, stats: 1 } } });
  const env = { GAS_SNAP: kv };
  const nowMs = Date.UTC(2026, 11, 23, 12, 0, 0);
  const r1 = await bumpStats("/v1/base/gas-snapshot", { env, nowMs });
  assert.equal(r1.storage, "kv");
  assert.equal(r1.bucket, "2026-12-23");
  assert.equal(r1.count, 6);
  assert.equal(r1.byRoute.data, 5);
  const r2 = await bumpStats("/stats", { env, nowMs });
  assert.equal(r2.count, 7);
  assert.equal(r2.byRoute.stats, 2);
  const st = await readStats({ env, nowMs });
  assert.equal(st.available, true);
  assert.equal(st.storage, "kv");
  assert.equal(st.dataRoutesTotal, 5);
  assert.equal(st.statsTotal, 2);
  assert.equal(st.today.count, 7);
  assert.equal(st.retentionDays, CONFIG.stats.bucketDays);
});
await t("bumpStats memory fallback + retention trim", async () => {
  const nowMs = Date.UTC(2026, 11, 23, 12, 0, 0);
  // Seed 7 old days in memory via direct bumps, then one old bucket must trim.
  const oldDays = ["2026-12-16", "2026-12-17", "2026-12-18", "2026-12-19", "2026-12-20", "2026-12-21", "2026-12-22"];
  for (const d of oldDays) await bumpStats("/", { env: {}, nowMs: Date.parse(d + "T12:00:00Z") });
  const r = await bumpStats("/", { env: {}, nowMs });
  assert.equal(r.storage, "memory");
  const st = await readStats({ env: {}, nowMs });
  assert.equal(st.available, true);
  assert.equal(st.storage, "memory");
  assert.ok(!Object.prototype.hasOwnProperty.call(st.days, "2026-12-16"), "oldest day must trim");
  assert.equal(Object.keys(st.days).length, CONFIG.stats.bucketDays);
});
await t("readStats honest empty (no fake availability)", async () => {
  // Fresh env: no KV bound and memory may carry prior-test state, so assert the
  // contract shape instead: available is a boolean consistent with dataRoutesTotal.
  const st = await readStats({ env: {}, nowMs: Date.UTC(2026, 11, 23, 12, 0, 0) });
  assert.equal(typeof st.available, "boolean");
  assert.equal(st.available, st.dataRoutesTotal > 0);
  assert.ok(["kv", "memory"].includes(st.storage));
  assert.equal(st.ok === false, false); // route adds ok:true at the handler
  assert.ok(st.today && typeof st.today.count === "number");
});

// ---- handler /stats route ----
await t("handler /stats returns ok + honest fields", async () => {
  // Seed today's bucket with prior data-route traffic so `available:true` is
  // the honest answer; the handler's own /stats bump only adds a "stats"
  // route key, which never flips `available` (data routes only).
  const today = new Date().toISOString().slice(0, 10);
  const kv = fakeKv({ [today]: { count: 3, byRoute: { data: 3 } } });
  const res = await fetchHandler(new Request("https://x.dev/stats"), { GAS_SNAP: kv }, {});
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.ok, true);
  assert.equal(j.service, CONFIG.service);
  assert.equal(j.version, CONFIG.version);
  assert.ok(Array.isArray(j.counted));
  assert.ok(j.counted.includes("/stats") && j.counted.includes("/"));
  assert.ok(j.notCounted.includes("/health") && j.notCounted.includes("/version"));
  assert.ok(j.privacy.includes("no PII"));
  assert.equal(j.lastIncrement.storage, "kv");
  assert.equal(j.stats.available, true);
  assert.equal(j.stats.today.byRoute.stats >= 1, true);
});
await t("handler /stats POST -> 405", async () => {
  const res = await fetchHandler(new Request("https://x.dev/stats", { method: "POST" }), {}, {});
  assert.equal(res.status, 405);
});
await t("handler counted routes bump; health/version do not", async () => {
  // memory storage: bump via a counted data route, confirm via /stats, then
  // hit /health and /version and confirm the total did NOT move.
  const before = (await readStats({ env: {} })).dataRoutesTotal;
  await bumpStats("/", { env: {}, nowMs: Date.now() });
  const mid = (await readStats({ env: {} })).dataRoutesTotal;
  assert.equal(mid, before + 1);
  await fetchHandler(new Request("https://x.dev/health"), {}, {});
  await fetchHandler(new Request("https://x.dev/version"), {}, {});
  const after = (await readStats({ env: {} })).dataRoutesTotal;
  assert.equal(after, mid, "health/version must not count");
});
await t("handler / no longer 405-blocked and route list includes /stats", async () => {
  const res = await fetchHandler(new Request("https://x.dev/nope"), {}, {});
  const j = await res.json();
  assert.ok(j.routes.includes("/stats"));
});

// ---- /history chart route (C-1049) ----
await t("parseHistoryLimit default + clamp + 400s", async () => {
  assert.deepEqual(parseHistoryLimit(null), { limit: CONFIG.history.defaultLimit });
  assert.deepEqual(parseHistoryLimit(""), { limit: CONFIG.history.defaultLimit });
  assert.deepEqual(parseHistoryLimit("5"), { limit: 5 });
  assert.equal(parseHistoryLimit("999").limit, CONFIG.history.maxLimit); // clamped
  assert.ok(parseHistoryLimit("0").error); // n >= 1
  assert.ok(parseHistoryLimit("-3").error);
  assert.ok(parseHistoryLimit("abc").error);
  assert.ok(parseHistoryLimit("5.5").error);
});

await t("historyPayload newest-first + field mapping", async () => {
  const p = historyPayload([
    { ts: "a", nativeGwei: 1, baseFeeGwei: 0.5, priorityGwei: 2 },
    { ts: "b", nativeGwei: 2, baseFeeGwei: null, priorityGwei: null },
    { ts: "c", nativeGwei: null }, // never-appendable junk, must be dropped
  ]);
  assert.equal(p.count, 2);
  assert.equal(p.newestFirst, true);
  assert.equal(p.items[0].timestamp, "b");
  assert.equal(p.items[0].gasPriceGwei, 2);
  assert.equal(p.items[0].baseFeeGwei, null);
  assert.equal(p.items[1].priorityGwei, 2);
  assert.deepEqual(historyPayload(null), { count: 0, newestFirst: true, items: [] });
});

await t("handler /history kv: ok, limit, newest-first, counted", async () => {
  const today = new Date().toISOString().slice(0, 10);
  const kv = fakeKv({ samples: [
    { ts: "t1", nativeGwei: 1, baseFeeGwei: 0.5, priorityGwei: 2 },
    { ts: "t2", nativeGwei: 0.02, baseFeeGwei: 0.01, priorityGwei: 1.5 },
    { ts: "t3", nativeGwei: 0.03 },
  ], stats: { [today]: { count: 2, byRoute: { data: 2 } } } });
  const res = await fetchHandler(new Request("https://x.dev/history?n=2"), { GAS_SNAP: kv }, {});
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.ok, true);
  assert.equal(j.service, CONFIG.service);
  assert.equal(j.version, CONFIG.version);
  assert.equal(j.storage, "kv");
  assert.equal(j.limit, 2);
  assert.equal(j.count, 2);
  assert.equal(j.items[0].timestamp, "t3"); // newest first
  assert.equal(j.items[0].gasPriceGwei, 0.03);
  assert.equal(j.items[1].timestamp, "t2");
  const st = await readStats({ env: { GAS_SNAP: kv } });
  assert.equal(st.today.byRoute.data, 3); // /history counts as a data route
});

await t("handler /history bad n -> 400 honest error", async () => {
  const res = await fetchHandler(new Request("https://x.dev/history?n=abc"), {}, {});
  assert.equal(res.status, 400);
  const j = await res.json();
  assert.equal(j.ok, false);
  assert.ok(j.error);
});

await t("handler /history empty is honest (ok:false, never fabricated)", async () => {
  const kv = fakeKv({ samples: [] });
  const res = await fetchHandler(new Request("https://x.dev/history"), { GAS_SNAP: kv }, {});
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.ok, false);
  assert.equal(j.count, 0);
  assert.deepEqual(j.items, []);
});

await t("handler /history default limit + route list + countedRoutes", async () => {
  const res = await fetchHandler(new Request("https://x.dev/nope"), {}, {});
  const j = await res.json();
  assert.ok(j.routes.includes("/history"));
  assert.ok(CONFIG.stats.countedRoutes.includes("/history"));
  const kv = fakeKv({ samples: Array.from({ length: 100 }, (_, i) => ({ ts: "t" + i, nativeGwei: i / 100 })) });
  const r = await fetchHandler(new Request("https://x.dev/history"), { GAS_SNAP: kv }, {});
  const jr = await r.json();
  assert.equal(jr.limit, CONFIG.history.defaultLimit);
  assert.equal(jr.items.length, CONFIG.history.defaultLimit);
});

// ---- hourly buckets (C-1157) ----
await t("hourBucket UTC hour truncation", async () => {
  assert.equal(hourBucket("2026-12-23T13:45:12.345Z"), "2026-12-23T13:00Z");
  assert.equal(hourBucket("2026-12-23T00:00:00Z"), "2026-12-23T00:00Z");
  assert.equal(hourBucket("junk"), null);
  assert.equal(hourBucket(null), null);
});

await t("hourlyBuckets shape + stats + honest gaps", async () => {
  // 24 hourly buckets, one per hour; middle bucket has samples, rest are gaps.
  const base = Date.parse("2026-12-23T00:00:00Z");
  const samples = [];
  samples.push({ ts: "junk", nativeGwei: 9 }); // junk BEFORE valid samples: order must not imply the anchor is the first valid ts; junk ts must be ignored
  for (let i = 0; i < 24; i++) {
    const ts = new Date(base + i * 3600000).toISOString();
    if (i === 12 || i === 13) {
      samples.push({ ts, nativeGwei: 1 + (i - 12) * 0.5, baseFeeGwei: 0.5, priorityGwei: 0.1 });
    } else if (i === 20) {
      samples.push({ ts, nativeGwei: 3 }); // no baseFee
    } else if (i === 23) {
      // C-1160 fixture fix: a sample in the LAST hour so the newest valid ts anchors
      // the window at 23:00 (what the windowStart/buckets[23] asserts document),
      // while buckets[0] stays an honest gap row (samples 0, avg null).
      samples.push({ ts, nativeGwei: 2 });
    }
  }
  const agg = hourlyBuckets(samples, { hours: 24, nowMs: base + 24 * 3600000 });
  assert.equal(agg.bucket, "hourly");
  assert.equal(agg.hours, 24);
  assert.equal(agg.buckets.length, 24); // count assert: one row per hour
  assert.equal(agg.windowStart, "2026-12-23T00:00:00.000Z"); // newest-sample-anchored (23:00 - 23h), not the clock
  assert.equal(agg.buckets[0].hour, "2026-12-23T23:00Z"); // newest first (matches the implementation + the hourly /history route)
  assert.equal(agg.buckets[23].hour, "2026-12-23T00:00Z"); // oldest last
  // Buckets are newest-first: hour i maps to index 23-i (C-1160: asserted against the
  // implementation's actual ordering, verified by direct probe of hourlyBuckets).
  assert.equal(agg.buckets[11].samples, 1);
  assert.equal(agg.buckets[11].avgGwei, 1);
  assert.equal(agg.buckets[10].avgGwei, 1.5);
  assert.equal(agg.buckets[10].minGwei, 1.5);
  assert.equal(agg.buckets[10].maxGwei, 1.5);
  const gap = agg.buckets[23]; // oldest hour: no sample -> honest gap row
  assert.equal(gap.samples, 0);
  assert.equal(gap.avgGwei, null); // honest gap, never fabricated
  assert.equal(gap.minGwei, null);
  const noFee = agg.buckets[3]; // i=20 sample, newest-first index 3
  assert.equal(noFee.samples, 1);
  assert.equal(noFee.avgBaseFeeGwei, null); // baseFee stats only from samples that carry it
  // empty window -> full fixed grid of honest gap rows anchored at the clock hour
  const empty = hourlyBuckets([], { hours: 24, nowMs: base });
  assert.equal(empty.buckets.length, 24); // count assert: fixed-length grid, never fabricated
  assert.equal(empty.windowStart, new Date(base - 23 * 3600000).toISOString()); // clock-hour anchored
  assert.ok(empty.buckets.every((b) => b.samples === 0 && b.avgGwei === null));
});

await t("hourlyBuckets clamps hours", async () => {
  const base = Date.parse("2026-12-23T12:00:00Z");
  const samples = [{ ts: new Date(base).toISOString(), nativeGwei: 1 }];
  const agg = hourlyBuckets(samples, { hours: 9999, nowMs: base });
  assert.equal(agg.hours, CONFIG.history.bucketHoursMax);
  assert.equal(agg.buckets.length, CONFIG.history.bucketHoursMax);
  const agg2 = hourlyBuckets(samples, { hours: 0, nowMs: base });
  assert.equal(agg2.hours, 1);
});

await t("handler /history?bucket=hourly shape + count", async () => {
  const base = Date.now() - 3 * 3600000;
  const samples = [];
  for (let i = 0; i < 4; i++) {
    samples.push({ ts: new Date(base + i * 3600000).toISOString(), nativeGwei: 0.01 * (i + 1), baseFeeGwei: 0.005, priorityGwei: 0.001 });
  }
  const kv = fakeKv({ samples });
  const res = await fetchHandler(new Request("https://x.dev/history?bucket=hourly&hours=4"), { GAS_SNAP: kv }, {});
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.ok, true);
  assert.equal(j.service, CONFIG.service);
  assert.equal(j.version, CONFIG.version);
  assert.equal(j.bucket, "hourly");
  assert.equal(j.hours, 4);
  assert.equal(j.count, 4); // count assert: one row per requested hour
  assert.equal(j.buckets.length, 4);
  assert.ok(j.buckets[j.buckets.length - 1].samples >= 1); // newest bucket has data
  assert.equal(typeof j.windowStart, "string");
  assert.ok(j.note.includes("honest gaps"));
  // every bucket row has the full stat shape
  for (const b of j.buckets) {
    assert.equal(typeof b.hour, "string");
    assert.ok(/T\d{2}:00Z$/.test(b.hour));
    assert.equal(typeof b.samples, "number");
    for (const k of ["minGwei", "maxGwei", "avgGwei", "minBaseFeeGwei", "maxBaseFeeGwei", "avgBaseFeeGwei"]) {
      assert.ok(b[k] === null || typeof b[k] === "number", `${k} must be number|null`);
    }
  }
});

await t("handler /history?bucket=hourly empty window is honest", async () => {
  const res = await fetchHandler(new Request("https://x.dev/history?bucket=hourly"), { GAS_SNAP: fakeKv({ samples: [] }) }, {});
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.ok, false); // honest: no data, never fabricated
  assert.equal(j.hours, CONFIG.history.bucketHoursDefault);
  assert.equal(j.count, CONFIG.history.bucketHoursDefault); // count assert: full 24-row grid
  assert.equal(j.buckets.length, CONFIG.history.bucketHoursDefault);
  assert.ok(j.buckets.every((b) => b.samples === 0 && b.avgGwei === null && /T\d{2}:00Z$/.test(b.hour)));
  assert.equal(typeof j.windowStart, "string");
});

await t("handler /history?bucket bogus + bad hours -> 400", async () => {
  const r1 = await fetchHandler(new Request("https://x.dev/history?bucket=weekly"), {}, {});
  assert.equal(r1.status, 400);
  const j1 = await r1.json(); // read once: a Response body cannot be consumed twice
  assert.ok(j1.error.includes("hourly"));
  assert.ok(j1.error.includes("daily"));
  const r2 = await fetchHandler(new Request("https://x.dev/history?bucket=hourly&hours=abc"), {}, {});
  assert.equal(r2.status, 400);
  assert.ok((await r2.json()).error.includes("integer"));
  const r3 = await fetchHandler(new Request("https://x.dev/history?bucket=hourly&hours=0"), {}, {});
  assert.equal(r3.status, 400);
  const r4 = await fetchHandler(new Request("https://x.dev/history?bucket=hourly&hours=9999"), {}, {});
  assert.equal(r4.status, 200);
  assert.equal((await r4.json()).hours, CONFIG.history.bucketHoursMax); // clamped, not 400
});

await t("handler /history default (no bucket) unchanged", async () => {
  const kv = fakeKv({ samples: [{ ts: "t1", nativeGwei: 1, baseFeeGwei: 0.5, priorityGwei: 2 }] });
  const res = await fetchHandler(new Request("https://x.dev/history?n=5"), { GAS_SNAP: kv }, {});
  const j = await res.json();
  assert.equal(j.newestFirst, true); // raw-samples contract untouched
  assert.equal(j.count, 1);
});

// ---- daily buckets (C-1174 v1.4.0) ----
await t("dailyBuckets shape + stats + honest gaps", async () => {
  // 7 daily buckets; middle day has samples, rest are gaps (mirror of the
  // hourly suite, day-granularity).
  const base = Date.parse("2026-12-17T00:00:00Z");
  const samples = [];
  samples.push({ ts: "junk", nativeGwei: 9 }); // junk must be ignored (never anchors)
  for (let i = 0; i < 7; i++) {
    const ts = new Date(base + i * 86400000).toISOString();
    if (i === 4 || i === 5) {
      samples.push({ ts, nativeGwei: 1 + (i - 4) * 0.5, baseFeeGwei: 0.5, priorityGwei: 0.1 });
    } else if (i === 6) {
      samples.push({ ts, nativeGwei: 2 }); // anchors the window at the newest valid ts (23:00-day); no baseFee in that row
    }
  }
  const agg = dailyBuckets(samples, { days: 7, nowMs: base + 7 * 86400000 });
  assert.equal(agg.bucket, "daily");
  assert.equal(agg.days, 7);
  assert.equal(agg.buckets.length, 7); // count assert: one row per day
  assert.equal(agg.windowStart, "2026-12-17T00:00:00.000Z"); // newest-sample-anchored (12-23 - 6d)
  assert.equal(agg.buckets[0].day, "2026-12-23"); // newest first
  assert.equal(agg.buckets[6].day, "2026-12-17"); // oldest last
  const mid = agg.buckets[2]; // i=4 sample -> newest-first index 2
  assert.equal(mid.samples, 1);
  assert.equal(mid.avgGwei, 1);
  const pair = agg.buckets[1]; // i=5 sample -> index 1
  assert.equal(pair.avgGwei, 1.5);
  assert.equal(pair.minGwei, 1.5);
  const noFee = agg.buckets[0]; // newest-day row carries no baseFee in its sample
  assert.equal(noFee.avgBaseFeeGwei, null); // baseFee stats only from samples that carry it
  const gap = agg.buckets[6 - 3]; // index 3: no sample -> honest gap row
  assert.equal(gap.samples, 0);
  assert.equal(gap.avgGwei, null);
  assert.equal(gap.minGwei, null);
  // empty window -> full fixed grid of honest gap rows anchored at the clock day
  const empty = dailyBuckets([], { days: 7, nowMs: base });
  assert.equal(empty.buckets.length, 7); // count assert: fixed-length grid, never fabricated
  assert.equal(empty.windowStart, new Date(base - 6 * 86400000).toISOString()); // clock-day anchored
  assert.ok(empty.buckets.every((b) => b.samples === 0 && b.avgGwei === null));
});

await t("dailyBuckets clamps days + old samples fall outside the window", async () => {
  const base = Date.parse("2026-12-23T12:00:00Z");
  const samples = [
    { ts: new Date(base - 10 * 86400000).toISOString(), nativeGwei: 9 }, // too old for a 7-day window
    { ts: new Date(base).toISOString(), nativeGwei: 1 },
  ];
  const agg = dailyBuckets(samples, { days: 9999, nowMs: base });
  assert.equal(agg.days, CONFIG.history.bucketDaysMax);
  assert.equal(agg.buckets.length, CONFIG.history.bucketDaysMax);
  const agg2 = dailyBuckets(samples, { days: 7, nowMs: base });
  assert.equal(agg2.days, 7);
  assert.equal(agg2.buckets[0].samples, 1); // only the in-window sample counted
  const agg3 = dailyBuckets(samples, { days: 0, nowMs: base });
  assert.equal(agg3.days, 1);
  // junk-only list behaves like an empty list (clock-anchored, all gaps)
  const junk = dailyBuckets([{ ts: "junk", nativeGwei: 5 }], { days: 2, nowMs: base });
  assert.ok(junk.buckets.every((b) => b.samples === 0));
});

await t("handler /history?bucket=daily shape + count", async () => {
  const base = Date.now() - 3 * 86400000;
  const samples = [];
  for (let i = 0; i < 4; i++) {
    samples.push({ ts: new Date(base + i * 86400000).toISOString(), nativeGwei: 0.01 * (i + 1), baseFeeGwei: 0.005, priorityGwei: 0.001 });
  }
  const kv = fakeKv({ samples });
  const res = await fetchHandler(new Request("https://x.dev/history?bucket=daily&days=4"), { GAS_SNAP: kv }, {});
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.ok, true);
  assert.equal(j.service, CONFIG.service);
  assert.equal(j.version, CONFIG.version);
  assert.equal(j.bucket, "daily");
  assert.equal(j.days, 4);
  assert.equal(j.count, 4); // count assert: one row per requested day
  assert.equal(j.buckets.length, 4);
  assert.ok(/\d{4}-\d{2}-\d{2}$/.test(j.buckets[0].day));
  assert.ok(j.buckets[j.buckets.length - 1].samples >= 1); // newest bucket has data
  assert.equal(typeof j.windowStart, "string");
  assert.ok(j.note.includes("honest gaps"));
  // every bucket row has the full stat shape
  for (const b of j.buckets) {
    assert.equal(typeof b.day, "string");
    assert.equal(typeof b.samples, "number");
    for (const k of ["minGwei", "maxGwei", "avgGwei", "minBaseFeeGwei", "maxBaseFeeGwei", "avgBaseFeeGwei"]) {
      assert.ok(b[k] === null || typeof b[k] === "number", `${k} must be number|null`);
    }
  }
});

await t("handler /history?bucket=daily empty window is honest", async () => {
  const res = await fetchHandler(new Request("https://x.dev/history?bucket=daily"), { GAS_SNAP: fakeKv({ samples: [] }) }, {});
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.ok, false); // honest: no data, never fabricated
  assert.equal(j.days, CONFIG.history.bucketDaysDefault);
  assert.equal(j.count, CONFIG.history.bucketDaysDefault); // count assert: full 7-row grid
  assert.equal(j.buckets.length, CONFIG.history.bucketDaysDefault);
  assert.ok(j.buckets.every((b) => b.samples === 0 && b.avgGwei === null && /^\d{4}-\d{2}-\d{2}$/.test(b.day)));
  assert.equal(typeof j.windowStart, "string");
});

await t("handler /history?bucket=daily bad days -> 400 / clamp", async () => {
  const r1 = await fetchHandler(new Request("https://x.dev/history?bucket=daily&days=abc"), {}, {});
  assert.equal(r1.status, 400);
  assert.ok((await r1.json()).error.includes("integer"));
  const r2 = await fetchHandler(new Request("https://x.dev/history?bucket=daily&days=0"), {}, {});
  assert.equal(r2.status, 400);
  assert.ok((await r2.json()).error.includes(">= 1"));
  const r3 = await fetchHandler(new Request("https://x.dev/history?bucket=daily&days=9999"), {}, {});
  assert.equal(r3.status, 200);
  assert.equal((await r3.json()).days, CONFIG.history.bucketDaysMax); // clamped, not 400
});

await t("handler /summary with samples: honest compact dashboard", async () => {
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const samples = [
    { ts: iso(now - 3 * 86400000), nativeGwei: 0.02, baseFeeGwei: 0.01, priorityGwei: 0.001, blockNumber: 100 },
    { ts: iso(now - 2 * 3600000), nativeGwei: 0.05, baseFeeGwei: 0.01, priorityGwei: 0.002, blockNumber: 101 },
    { ts: iso(now - 60000), nativeGwei: 1.5, baseFeeGwei: 0.01, priorityGwei: 0.003, blockNumber: 102 },
  ];
  const res = await fetchHandler(new Request("https://x.dev/summary"), { GAS_SNAP: fakeKv({ samples }) }, {});
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.ok, true);
  assert.equal(j.service, "base-gas-snap");
  assert.equal(j.version, CONFIG.version);
  assert.equal(j.verdict, "expensive"); // latest 1.5 gwei >= expensiveGwei (1)
  assert.equal(j.latest.gasPriceGwei, 1.5);
  assert.equal(j.latest.blockNumber, 102);
  assert.equal(j.window.samples, 3);
  assert.equal(j.window.minGwei, 0.02);
  assert.equal(j.window.maxGwei, 1.5);
  assert.equal(j.window.avgGwei, round9((0.02 + 0.05 + 1.5) / 3));
  assert.equal(j.window.firstTs, samples[0].ts);
  assert.equal(j.window.lastTs, samples[2].ts);
  // Grid counts are clock-dependent (24h hourly window vs UTC-day grid), so
  // assert the structural invariants instead of exact numbers.
  assert.equal(j.window.hourlyBuckets.hours, CONFIG.history.bucketHoursDefault);
  assert.ok(j.window.hourlyBuckets.nonEmpty >= 2 && j.window.hourlyBuckets.nonEmpty <= CONFIG.history.bucketHoursDefault);
  assert.equal(j.window.dailyBuckets.days, CONFIG.history.bucketDaysDefault);
  assert.ok(j.window.dailyBuckets.nonEmpty >= 2 && j.window.dailyBuckets.nonEmpty <= CONFIG.history.bucketDaysDefault);
  assert.equal(j.storage, "kv");
});

await t("handler /summary empty history is honest", async () => {
  const res = await fetchHandler(new Request("https://x.dev/summary"), { GAS_SNAP: fakeKv({ samples: [] }) }, {});
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.ok, false); // honest empty, never fabricated
  assert.equal(j.verdict, "unknown");
  assert.equal(j.latest, null);
  assert.equal(j.window.samples, 0);
  assert.equal(j.window.minGwei, null);
  assert.equal(j.window.maxGwei, null);
  assert.equal(j.window.avgGwei, null);
  assert.equal(j.window.firstTs, null);
  assert.equal(j.window.lastTs, null);
  assert.equal(j.window.hourlyBuckets.nonEmpty, 0);
  assert.equal(j.window.dailyBuckets.nonEmpty, 0);
});

await t("handler /summary drops junk samples / counts the hit", async () => {
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const samples = [
    { ts: iso(now - 60000), nativeGwei: 0.03, baseFeeGwei: 0.01, priorityGwei: null, blockNumber: 10 },
    { ts: "not-a-date", nativeGwei: 9.9, baseFeeGwei: null, priorityGwei: null }, // junk ts -> excluded
    { ts: iso(now - 30000), nativeGwei: null, baseFeeGwei: null }, // no native -> excluded
  ];
  const res = await fetchHandler(new Request("https://x.dev/summary"), { GAS_SNAP: fakeKv({ samples }) }, {});
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.window.samples, 1); // only the valid sample counts
  assert.equal(j.verdict, "cheap"); // 0.03 gwei <= cheapGwei (0.05)
  // counted route: stats bucket must include this data hit. fakeKv keeps a
  // plain map when seeded with an object, so put() stores under "stats" there.
  const kv = { samples };
  const kvWrapped = fakeKv(kv);
  const res2 = await fetchHandler(new Request("https://x.dev/summary"), { GAS_SNAP: kvWrapped }, {});
  assert.equal(res2.status, 200);
  const statsRaw = await kvWrapped.get("stats");
  const day = new Date().toISOString().slice(0, 10);
  assert.ok(statsRaw && statsRaw[day] && statsRaw[day].byRoute && statsRaw[day].byRoute.data >= 1, "summary hit counted as a data route");
});

console.log(`${pass} passed`);