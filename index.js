// settlement-collector — RAEN fleet paid-route telemetry (STACI, Nov 2026)
// Receives settlement-funnel events from every x402 service, keeps an
// in-memory + on-disk (volume) ring buffer, exposes aggregate funnel stats:
// challenges (402), settled (200-on-paid), failures, latency, revenue estimate.
// Auth: services send X-COLLECTOR-KEY (set via fly secrets). Read endpoints public.
const express = require("express");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { paymentMiddleware } = require("@x402/express");
const { x402ResourceServer, HTTPFacilitatorClient } = require("@x402/core/server");
const { ExactEvmScheme } = require("@x402/evm/exact/server");
const {
  CANONICAL_PAY_TO, loadOrCreateSigningKey, canonicalJson, probe,
  probeManifestAndQuote, buildCertificate, assembleCertificate, isHexAddress,
} = require("./certify");
const { loadConfig, buildReport, renderHtml, sendViaResend } = require("./report");
const { wireStorefront } = require("./storefront");
const { wireClearing } = require("./clearing");
// CHAIN TRUTH (CROWN 2026-11-26, LEDGER-AMOUNT-CHAIN-DRIFT): revenue figures
// come from receipt-verified transfer values, never from telemetry list price.
const { settledAmount, chainCorrection, setCorrection, listCorrections, isChainSourced } = require("./chain-truth");
// Q-20261216182925-2: canonical BigInt USDC decoding (log data -> atoms -> USD)
// Q-20261216182922: crawler/dust-scatter payer registry + classifier
const { parseUsdAmount } = require("./usdc-amount");
const { loadCrawlerWallets } = require("./crawler-wallets");
const { classifyPayer, fetchPayeeCount } = require("./payer-class");
const { ingestTx, resolveUsdcTransfer } = require("./ingest-chain");
// IDEA-P3 beacon v0: /hit + /hits.json UA classification (hit-beacon.js / ua-class.js)
const { wireHitBeacon } = require("./hit-beacon");
// Q-20261231090650: cap only challenge events; never evict settled/delivery/failed
const { DEFAULT_MAX_CHALLENGES, countChallenges, trimEvents, parseEventLog } = require("./event-window");
const { createChainInboundScanner } = require("./chain-inbound-runner");
const { chainCoverage } = require("./chain-inbound");
const { createTreasuryReader, USDC_BASE } = require("./treasury-balance");

const PORT = process.env.PORT || 3000;
const COLLECTOR_KEY = process.env.COLLECTOR_KEY || "";
const REPORT_CRON_SECRET = process.env.REPORT_CRON_SECRET || "";
const DATA_FILE = path.join("/data", "events.jsonl").replace(/\//g, require("path").sep);
// Windowing (Q-20261231090650): challenge events are capped at MAX_EVENTS (newest kept);
// every other event keeps forever in memory so /ledger.json never loses a settlement.
const MAX_EVENTS = Number(process.env.MAX_CHALLENGE_EVENTS) || DEFAULT_MAX_CHALLENGES;

const app = express();
app.use(express.json({ limit: "256kb" }));

app.get("/status", (_req, res) => res.sendFile(path.join(__dirname, "status.html")));

app.get("/proof", (_req, res) => res.sendFile(path.join(__dirname, "proof.html")));

app.get("/ledger.html", (_req, res) => res.sendFile(path.join(__dirname, "ledger.html")));

// Canonical short link — 302 to the canonical /ledger.html page.
app.get("/ledger", (_req, res) => res.redirect(302, "/ledger.html"));

// Public sales ledger (JSON) — straight from our own settlement records.
// TRUTH FIX (Nov 11): external vs internal split. RAEN-owned wallets
// (raen-wallets.json) are internal test traffic: they never inflate
// distinct_external_payers or total_external_usdc.
const RAEN_WALLETS_FILE = path.join(__dirname, "raen-wallets.json");
function loadInternalWallets() {
  const fallback = [
    "0xfbc0eb7811d477e55261d956df39f0046e192240", // AgentCash payer
    "0x9b8a27e03ceba490953cda8ab1291c0e13baf72f", // RAEN treasury (payTo)
  ];
  try {
    const cfg = JSON.parse(fs.readFileSync(RAEN_WALLETS_FILE, "utf8"));
    if (Array.isArray(cfg.internal_wallets) && cfg.internal_wallets.length) {
      return { set: new Set(cfg.internal_wallets.map(w => String(w).toLowerCase())), labels: cfg._labels || {} };
    }
  } catch (e) { console.error("raen-wallets.json load failed, using fallback:", e.message); }
  return { set: new Set(fallback), labels: {} };
}
const internalWallets = loadInternalWallets();
const isInternalPayer = (p) => Boolean(p) && internalWallets.set.has(String(p).toLowerCase());

// Crawler / dust-scatter payers (Q-20261216182922): loaded from crawler-wallets.json
// (+ CRAWLER_WALLETS env). Never counted as external revenue or distinct external payers.
const crawlerWallets = loadCrawlerWallets();
const crawlerWalletSet = new Set(crawlerWallets);
const isCrawlerPayer = (p) => Boolean(p) && crawlerWalletSet.has(String(p).toLowerCase());
const PAYER_PROFILES_FILE = path.join("/data", "payer-profiles.json").replace(/\//g, path.sep);
let payerProfiles = {};
try {
  if (fs.existsSync(PAYER_PROFILES_FILE)) payerProfiles = JSON.parse(fs.readFileSync(PAYER_PROFILES_FILE, "utf8")) || {};
} catch (e) { console.error("payer-profiles.json load failed:", e.message); }
const classify = (payer) => classifyPayer(payer, payerProfiles, { internal: internalWallets.set, crawlers: crawlerWalletSet });

const BASE_RPC = process.env.BASE_RPC || "https://base-rpc.publicnode.com";
async function baseRpc(method, params) {
  const r = await fetch(BASE_RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined,
  });
  if (!r.ok) throw new Error(`rpc ${method} http ${r.status}`);
  const j = await r.json();
  if (j.error) throw new Error(`rpc ${method}: ${j.error.message || JSON.stringify(j.error)}`);
  return j.result;
}

// Re-derive a settled tx's amount from its Base receipt Transfer log and record a
// chain-truth correction when telemetry omitted/mispriced it (Q-20261216182925-2).
async function reconcileTxFromChain(tx) {
  const t = await resolveUsdcTransfer(tx, { rpcFn: baseRpc, payTo: CANONICAL_PAY_TO });
  const evidence = `Base receipt block ${t.block}: USDC Transfer ${t.amount_atomic} atoms = ${t.amount_usd} USDC from ${t.payer} to ${t.payee}; decoded by ingest-chain (Q-20261216182925-2)`;
  const corr = setCorrection(t.tx, t.amount_usd, evidence);
  return { ...t, correction: corr };
}
const reconciling = new Set();
function scheduleReconcile(tx) {
  const h = String(tx || "").toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(h) || reconciling.has(h)) return;
  reconciling.add(h);
  // Production only: background RPC verify must not keep short-lived test/server
  // processes alive or add latency to the telemetry ack.
  if (!COLLECTOR_KEY) { reconciling.delete(h); return; }
  setTimeout(() => {
    reconcileTxFromChain(h)
      .then((r) => console.log(`[chain-reconcile] ${h} -> ${r.amount_usd} USDC (${r.amount_atomic} atoms)`))
      .catch((e) => console.warn(`[chain-reconcile] ${h} failed: ${e.message}`))
      .finally(() => reconciling.delete(h));
  }, 0).unref?.();
}

app.get("/ledger.json", (_req, res) => {
  const settled = events.filter(e => e.event === "settled");
  const verified = settled.filter(e => Boolean(e.tx)); // TRUTH (Nov 11): only tx-bearing settles count as revenue
  const perService = {};
  const externalPayers = new Set();
  const crawlerPayers = new Set();
  let totalExternal = 0, totalInternal = 0, totalCrawler = 0, internalCount = 0, crawlerCount = 0, unattributed = 0, totalUnattributed = 0, totalUnverified = 0;
  let lastUpdated = 0;
  const transactions = [];
  for (const e of verified) {
    const amount = settledAmount(e); // chain-verified transfer value when reconciled (TRUTH)
    const corrected = Boolean(chainCorrection(e));
    if (e.ts > lastUpdated) lastUpdated = e.ts;
    const cls = classify(e.payer);
    const internal = cls.class === "internal";
    const crawler = cls.class === "crawler";
    const attributed = Boolean(e.payer && e.tx);
    if (!attributed) unattributed += 1;
    if (internal) { totalInternal += amount; internalCount += 1; }
    else if (crawler) { totalCrawler += amount; crawlerCount += 1; crawlerPayers.add(e.payer.toLowerCase()); }
    else if (attributed) {
      totalExternal += amount;
      externalPayers.add(e.payer.toLowerCase());
    } else totalUnattributed += amount;
    const s = (perService[e.service] ||= { settled_tx_count: 0, settled_usdc: 0, settled_usdc_external: 0, settled_usdc_internal: 0, settled_usdc_crawler: 0 });
    s.settled_tx_count += 1;
    s.settled_usdc = Math.round((s.settled_usdc + amount) * 10000) / 10000;
    if (internal) s.settled_usdc_internal = Math.round((s.settled_usdc_internal + amount) * 10000) / 10000;
    else if (crawler) s.settled_usdc_crawler = Math.round((s.settled_usdc_crawler + amount) * 10000) / 10000;
    else if (attributed) s.settled_usdc_external = Math.round((s.settled_usdc_external + amount) * 10000) / 10000;
    else s.settled_usdc_unattributed = Math.round(((s.settled_usdc_unattributed || 0) + amount) * 10000) / 10000;
    const classification = internal ? "internal" : (crawler ? "crawler" : (attributed ? "external" : "unattributed"));
    transactions.push({
      service: e.service, route: e.route, ts: e.ts,
      amount_usd: amount, payer: e.payer || null, tx: e.tx || null,
      amount_source: isChainSourced(e) ? "chain-verified-receipt" : "service-telemetry-list-price",
      quoted_usd: corrected ? (e.price_usd || 0) : undefined,
      classification,
      payer_label: internal
        ? (internalWallets.labels[String(e.payer).toLowerCase()] || "RAEN test")
        : (crawler ? "crawler (dust-scatter)" : (attributed ? "external" : "unattributed")),
    });
  }
  // unverified = settled events with no tx hash (telemetry-only, not on-chain money)
  let unverifiedCount = 0, unverifiedUsd = 0;
  for (const e of settled) {
    if (!e.tx) { unverifiedCount += 1; unverifiedUsd += settledAmount(e); }
  }
  const r4 = (n) => Math.round(n * 10000) / 10000;
  res.json({
    total_settled_usdc: r4(totalExternal + totalInternal + totalCrawler + totalUnattributed),
    total_external_usdc: r4(totalExternal),
    total_internal_usdc: r4(totalInternal),
    total_crawler_usdc: r4(totalCrawler),
    total_unattributed_usdc: r4(totalUnattributed),
    total_unverified_usdc: r4(unverifiedUsd),
    settled_tx_count: verified.length,
    settled_tx_count_unverified: unverifiedCount,
    settled_tx_count_external: verified.length - internalCount - crawlerCount - unattributed,
    settled_tx_count_internal: internalCount,
    settled_tx_count_crawler: crawlerCount,
    settled_tx_count_unattributed: unattributed,
    note: "Counts include only settlements with an on-chain tx hash (TRUTH law, 2026-11-11). Crawler/dust-scatter payers are internal-class (not external revenue). Totals are a FLOOR for blocks before chain_inbound.complete_from_block (older inbound transfers without service telemetry are not counted; chain_inbound.note explains coverage).",
    chain_inbound: chainCoverage(chainInbound.state),
    distinct_payers: externalPayers.size,
    distinct_external_payers: externalPayers.size,
    distinct_crawler_payers: crawlerPayers.size,
    per_service: perService,
    transactions: transactions.slice(-500).reverse(),
    last_updated: lastUpdated || null,
  });
});

// RECEIPTS (Tiffany 2026-12-12, OWNER ORDER): per-settlement receipt feed extending
// /ledger.json. Every row flags whether the payer is a RAEN-owned wallet, so a
// machine buyer (or a human principal) can tell internal self-test traffic from
// external revenue without trusting a label. Read-only; no state change.
app.get("/receipts.json", (_req, res) => {
  const verified = events.filter(e => e.event === "settled" && Boolean(e.tx));
  const r4 = (n) => Math.round(n * 10000) / 10000;
  const receipts = verified.map(e => {
    const amount = settledAmount(e);
    const cls = classify(e.payer);
    const internal = cls.class === "internal";
    const crawler = cls.class === "crawler";
    const attributed = Boolean(e.payer && e.tx);
    const receiptId = crypto.createHash("sha256")
      .update([e.tx, e.service, e.route, amount, e.payer || ""].join("|"))
      .digest("hex");
    return {
      receipt_id: receiptId,
      service: e.service,
      route: e.route,
      ts: e.ts,
      amount_usd: amount,
      amount_source: isChainSourced(e) ? "chain-verified-receipt" : "service-telemetry-list-price",
      payer: e.payer || null,
      payer_label: internal
        ? (internalWallets.labels[String(e.payer).toLowerCase()] || "RAEN test")
        : (crawler ? "crawler (dust-scatter)" : (attributed ? "external" : "unattributed")),
      own_wallet: internal,
      classification: internal ? "internal" : (crawler ? "crawler" : (attributed ? "external" : "unattributed")),
      tx: e.tx,
      network: "eip155:8453",
      asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      pay_to: "0x9b8a27e03ceba490953cda8ab1291c0e13baf72f",
      explorer: `https://basescan.org/tx/${e.tx}`,
    };
  }).reverse();
  const external = receipts.filter(r => r.classification === "external");
  const crawler = receipts.filter(r => r.classification === "crawler");
  res.json({
    note: "Per-settlement receipts. own_wallet=true means the payer is a RAEN-owned wallet (internal test traffic, NOT revenue). classification=crawler means a known dust-scatter/breadth payer (also NOT external revenue). Only classification=external rows are external revenue.",
    total_receipts: receipts.length,
    external_receipts: external.length,
    crawler_receipts: crawler.length,
    own_wallet_receipts: receipts.filter(r => r.own_wallet).length,
    total_external_usdc: r4(external.reduce((a, r) => a + r.amount_usd, 0)),
    total_crawler_usdc: r4(crawler.reduce((a, r) => a + r.amount_usd, 0)),
    receipts,
  });
});

let events = [];
let challengeEvents = 0;
// Q-20261231090650: restore ALL non-challenge events (settled/delivery/failed/retry)
// plus the newest MAX_EVENTS challenge events. The old restore sliced the last 20,000
// lines, which dropped old settlements as challenge volume grew (155,430 lines on disk,
// only 30 settled inside the last 20,000).
try {
  if (fs.existsSync(DATA_FILE)) {
    events = parseEventLog(fs.readFileSync(DATA_FILE, "utf8"), MAX_EVENTS);
    challengeEvents = countChallenges(events);
    console.log(`restored ${events.length} events (${challengeEvents} challenge, ${events.length - challengeEvents} other)`);
  }
} catch (e) { console.error("restore failed:", e.message); }

function recordEvent(ev) {
  events.push(ev);
  if (ev && ev.event === "challenge") challengeEvents++;
  // trim lazily: only when the challenge window is exceeded (amortized O(1) per push)
  if (challengeEvents > MAX_EVENTS + Math.min(500, MAX_EVENTS)) {
    events = trimEvents(events, MAX_EVENTS);
    challengeEvents = countChallenges(events);
  }
}

let flushTimer = null;
function persist(ev) {
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.appendFileSync(DATA_FILE, JSON.stringify(ev) + "\n");
  } catch (e) { /* volume absent — memory-only, fine */ }
}

// CHAIN-INBOUND BACKFILL (Q-20261231090650): the ledger is telemetry-first, so a
// Base USDC payment to the treasury from a service that emits no telemetry event
// was invisible (34 transfers / 0.137348 USDC missing since the 2026-12-16
// register). This scanner pages eth_getLogs (50k-block chunks) over USDC Transfer
// logs with `to` = canonical payee and records any unseen tx as a settled event
// (service "chain-inbound", source "chain-scan"). Cursor: /data/chain-inbound-cursor.json.
const CHAIN_INBOUND_CURSOR = path.join("/data", "chain-inbound-cursor.json").replace(/\//g, path.sep);
const CHAIN_INBOUND_INTERVAL_MS = Number(process.env.CHAIN_INBOUND_INTERVAL_MS) || 1800000;
const CHAIN_INBOUND_CHUNKS = Number(process.env.CHAIN_INBOUND_CHUNKS_PER_RUN) || 40;
const CHAIN_INBOUND_START_BLOCK = process.env.CHAIN_INBOUND_START_BLOCK
  ? Number(process.env.CHAIN_INBOUND_START_BLOCK) : null;
const chainInbound = createChainInboundScanner({
  events: () => events,
  recordEvent,
  persist,
  rpcFn: baseRpc,
  payee: CANONICAL_PAY_TO,
  cursorFile: CHAIN_INBOUND_CURSOR,
  confirmations: Number(process.env.CHAIN_INBOUND_CONFIRMATIONS) || 10,
  maxChunksPerRun: CHAIN_INBOUND_CHUNKS,
  startBlock: CHAIN_INBOUND_START_BLOCK,
  log: console,
});

app.get("/ops/chain-inbound", (_req, res) => res.json({
  note: "Base USDC inbound chain scan (Q-20261231090650): records inbound transfers with no telemetry event as settled events (service chain-inbound, source chain-scan).",
  payee: CANONICAL_PAY_TO,
  running: chainInbound.isRunning(),
  cursor: chainInbound.state,
}));
app.post("/ops/chain-inbound/scan", async (req, res) => {
  const secret = REPORT_CRON_SECRET || COLLECTOR_KEY;
  if (!secret) return res.status(503).json({ ok: false, error: "chain-inbound endpoint unconfigured" });
  const supplied = req.get("x-report-secret") || req.get("x-collector-key") || "";
  if (supplied !== secret) return res.status(401).json({ ok: false, error: "unauthorized" });
  const b = req.body || {};
  const out = await chainInbound.run({ fromBlock: b.fromBlock, toBlock: b.toBlock, maxChunks: b.maxChunks });
  res.status(out.ok ? 200 : 500).json(out);
});

// Live Base USDC balance of the canonical treasury (for the /live page).
// Replaces the hard-coded "Treasury (0x9b8a, Base)" string in live.html with
// the on-chain value read by eth_call. Read-only, cached 60s.
const treasuryReader = createTreasuryReader({
  rpcFn: baseRpc,
  address: CANONICAL_PAY_TO,
  usdc: USDC_BASE,
  ttlMs: Number(process.env.TREASURY_CACHE_MS) || 60 * 1000,
});
app.get("/treasury.json", async (_req, res) => {
  try {
    res.json(await treasuryReader.read());
  } catch (e) {
    res.status(502).json({
      error: "treasury balance unavailable",
      detail: e.message,
      address: CANONICAL_PAY_TO,
      network: "eip155:8453",
      asset: USDC_BASE,
    });
  }
});

app.get("/health", (_req, res) => res.json({
  status: "ok", service: "settlement-collector", events: events.length,
}));

app.post("/events", (req, res) => {
  if (COLLECTOR_KEY && req.get("x-collector-key") !== COLLECTOR_KEY) {
    return res.status(401).json({ error: "bad collector key" });
  }
  const b = req.body || {};
  if (!b.service || !b.event) return res.status(400).json({ error: "service and event required" });
  const ev = {
    service: String(b.service).slice(0, 64),
    event: String(b.event).slice(0, 32),        // challenge | settled | settled-unverified | delivery | failed | retry
    route: String(b.route || "").slice(0, 128),
    price_usd: Number(b.price_usd) || 0,
    status: Number(b.status) || 0,
    error_class: String(b.error_class || "").slice(0, 64),
    latency_ms: Number(b.latency_ms) || 0,
    tx: String(b.tx || "").slice(0, 80),
    payer: String(b.payer || "").slice(0, 64),
    product_digest: String(b.product_digest || "").slice(0, 128), // claims delivery-binding (Staci, 2026-11-24): sha256 of delivered payload bytes
    ts: Date.now(),
  };
  recordEvent(ev);
  persist(ev);
  // Q-20261216182925-2: a settled event whose telemetry carried no price (route
  // missing from the service's priceMap) must not stay at 0 forever. Re-derive
  // the amount from the Base receipt's USDC Transfer log in the background and
  // record a chain-truth correction (production only; see scheduleReconcile).
  if (ev.event === "settled" && ev.tx && !ev.price_usd) scheduleReconcile(ev.tx);
  // CLAIMS DELIVERY-BINDING (Staci, 2026-11-24): a tx-bearing settled/delivery
  // event from a SERVICE's own route is delivery evidence — hand it to the
  // storefront binder, which matches it to the watcher order by tx (facilitator
  // routes are filtered there: they prove payment, not product delivery).
  try { if (storefrontStore && storefrontStore.recordDeliveryEvidence) storefrontStore.recordDeliveryEvidence(ev); }
  catch (e) { console.error("delivery-evidence hook failed:", e.message); }
  res.json({ ok: true });
});

// CHAIN-TRUTH CORRECTIONS (CROWN 2026-11-26): receipt-verified amounts override
// telemetry list prices. Public read; key-gated write (no secret is ever displayed).
app.get("/ops/chain-corrections", (_req, res) => res.json({
  note: "receipt-verified settled amounts; these override telemetry price_usd in all revenue surfaces",
  corrections: listCorrections(),
}));
app.post("/ops/chain-correct", (req, res) => {
  const secret = REPORT_CRON_SECRET || COLLECTOR_KEY;
  if (!secret) return res.status(503).json({ ok: false, error: "correction endpoint unconfigured" });
  const supplied = req.get("x-report-secret") || req.get("x-collector-key") || "";
  if (supplied !== secret) return res.status(401).json({ ok: false, error: "unauthorized" });
  const b = req.body || {};
  const out = setCorrection(b.tx, b.amount_usd, b.evidence);
  res.status(out.ok ? 200 : 400).json(out.ok
    ? { ...out, note: "correction applied to /ledger.json, /stats, /certify and value reports" }
    : out);
});

// Aggregates: overall + per-service funnel and revenue estimate
app.get("/stats", (_req, res) => {
  const day = Date.now() - 86400000;
  function agg(list) {
    const byEvent = {};
    for (const e of list) byEvent[e.event] = (byEvent[e.event] || 0) + 1;
    const settled = byEvent.settled || 0;
    const challenges = byEvent.challenge || 0;
    const verified = list.filter(e => e.event === "settled" && e.tx); // TRUTH: revenue = tx-verified only
    // TRUTH split (RE-AUDIT Nov 16): internal RAEN-wallet settles must never
    // inflate the headline revenue figure. revenue_usd now counts EXTERNAL
    // tx-verified settles only; internal splits into its own field.
    // Q-20261216182922: known dust-scatter crawler payers are neither external
    // revenue nor internal test traffic -> their own bucket.
    const externalVerified = verified.filter(e => classify(e.payer).class === "external");
    const internalVerified = verified.filter(e => classify(e.payer).class === "internal");
    const crawlerVerified = verified.filter(e => classify(e.payer).class === "crawler");
    const revenue = externalVerified.reduce((s, e) => s + settledAmount(e), 0);
    const internalRevenue = internalVerified.reduce((s, e) => s + settledAmount(e), 0);
    const crawlerRevenue = crawlerVerified.reduce((s, e) => s + settledAmount(e), 0);
    const unverifiedRevenue = list.filter(e => e.event === "settled" && !e.tx)
      .reduce((s, e) => s + settledAmount(e), 0);
    const lat = list.filter(e => e.event === "settled" && e.latency_ms > 0)
      .map(e => e.latency_ms).sort((a, b) => a - b);
    return {
      challenges, settled, settled_verified: verified.length,
      settled_unverified: settled - verified.length,
      failed: byEvent.failed || 0, retries: byEvent.retry || 0,
      convert_pct: challenges + settled ? Math.round(100 * settled / (challenges + settled)) : null,
      revenue_usd: Math.round(revenue * 10000) / 10000,
      revenue_external_usd: Math.round(revenue * 10000) / 10000,
      revenue_internal_usd: Math.round(internalRevenue * 10000) / 10000,
      revenue_crawler_usd: Math.round(crawlerRevenue * 10000) / 10000,
      revenue_unverified_usd: Math.round(unverifiedRevenue * 10000) / 10000,
      p50_ms: lat.length ? lat[Math.floor(lat.length / 2)] : null,
      p95_ms: lat.length ? lat[Math.ceil(lat.length * 0.95) - 1] : null,
    };
  }
  const byService = {};
  for (const e of events) (byService[e.service] ||= { all: [], day: [] });
  for (const e of events) { byService[e.service].all.push(e); if (e.ts >= day) byService[e.service].day.push(e); }
  const out = {};
  for (const [svc, l] of Object.entries(byService)) out[svc] = { "24h": agg(l.day), all: agg(l.all) };
  res.json({ fleet_24h: agg(events.filter(e => e.ts >= day)), services: out });
});

// recent failures for debugging paid routes
app.get("/failures", (_req, res) => {
  res.json(events.filter(e => e.event === "failed" || (e.event === "challenge" && e.status >= 500)).slice(-100).reverse());
});

// ---- DEMAND MINING (Bean, Nov 16): classify failed challenges by error_class x route ----
// A "failed challenge" is event=failed, or a challenge that answered >=500 (http_500 on a
// paid path). output: machine-readable demand report — per route: failures_7d,
// class_breakdown, per-day trend, interpretation.
function classifyEvents(list) {
  const byRoute = {};
  for (const e of list) {
    const key = `${e.service} ${e.route || "(root)"}`;
    const r = (byRoute[key] ||= { service: e.service, route: e.route || "(root)", counts: {}, days: {} });
    const ec = e.error_class || (e.status >= 500 ? `http_${e.status}` : e.status ? `http_${e.status}` : "unclassified");
    r.counts[ec] = (r.counts[ec] || 0) + 1;
    const day = new Date(e.ts).toISOString().slice(0, 10);
    r.days[day] = (r.days[day] || 0) + 1;
  }
  const now = Date.now();
  const day1 = now - 86400000;
  const out = [];
  for (const r of Object.values(byRoute)) {
    const f24 = Object.entries(r.days)
      .filter(([d]) => new Date(`${d}T00:00:00Z`).getTime() >= day1)
      .reduce((s, [, n]) => s + n, 0);
    const breakdown = {};
    for (const [k, v] of Object.entries(r.counts)) breakdown[k] = v;
    let interpretation = "normal — monitor";
    if (breakdown.client_abort > 5) interpretation = "TIMEOUT PROBLEM: buyers give up waiting — check handler latency/LLM timeout on this route";
    if (breakdown.http_404 > 10) interpretation = "DOC/ROUTE MISMATCH: docs point at a route that 404s — fix docs or add the route";
    if (breakdown.http_500 > 0) interpretation = "P0: 500s on a paid path — real buyers hitting server errors";
    out.push({
      service: r.service, route: r.route,
      failures_7d: Object.values(r.counts).reduce((s, n) => s + n, 0),
      failures_24h: f24,
      class_breakdown: breakdown,
      trend_daily: r.days,
      interpretation,
    });
  }
  return out.sort((a, b) => b.failures_7d - a.failures_7d);
}

app.get("/stats/classify", (_req, res) => {
  const days = Math.min(Number(_req.query.days) || 7, 90);
  const since = Date.now() - days * 86400000;
  const win = events.filter(e => e.ts >= since);
  const failed = win.filter(e => e.event === "failed" || (e.event === "challenge" && e.status >= 500));
  const routes = classifyEvents(failed);
  const flags = {
    timeout_routes: routes.filter(r => r.class_breakdown.client_abort > 5).map(r => ({ service: r.service, route: r.route, client_aborts_24h: r.failures_24h })),
    notfound_routes: routes.filter(r => r.class_breakdown.http_404 > 10).map(r => ({ service: r.service, route: r.route, count_7d: r.class_breakdown.http_404 })),
    p0_paid_500s: routes.filter(r => r.class_breakdown.http_500 > 0).map(r => ({ service: r.service, route: r.route, count_7d: r.class_breakdown.http_500 })),
  };
  res.json({
    generated_at: new Date().toISOString(),
    window_days: days,
    total_challenges_7d: win.filter(e => e.event === "challenge").length,
    total_failures_7d: failed.length,
    flags,
    routes,
  });
});
// ---- client value-ledger reports (retention weapon, REVENUE-STRATEGY-V2) ----
const valueConfig = loadConfig();

function wantHtml(req) {
  return req.query.format === "html" || (req.headers.accept || "").includes("text/html");
}

// GET /report?client=X&period=week  (default json; ?format=html for the human email page)
app.get("/report", (req, res) => {
  const client = String(req.query.client || "");
  const period = String(req.query.period || "week");
  const report = buildReport(events, valueConfig, client, period);
  if (!report) return res.status(404).json({ error: `unknown client '${client}'` });
  if (wantHtml(req)) return res.type("html").send(renderHtml(report));
  res.json(report);
});

// POST /report/send {email} — render the HTML report and email it via Resend
// Secret-gated: this can send mail as ops@royalruby.io to any address, so it
// must never be an open relay. Same secret family as /report/cron.
app.post("/report/send", async (req, res) => {
  const secret = REPORT_CRON_SECRET || COLLECTOR_KEY;
  if (!secret || (req.query.secret !== secret && req.headers["x-report-secret"] !== secret))
    return res.status(401).json({ error: "bad secret" });
  const b = req.body || {};
  const client = String(b.client || "");
  const period = String(b.period || "week");
  const email = String(b.email || "").trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: "valid email required" });
  const report = buildReport(events, valueConfig, client, period);
  if (!report) return res.status(404).json({ error: `unknown client '${client}'` });
  try {
    const out = await sendViaResend(report, renderHtml(report), email, process.env.RESEND_API_KEY);
    res.json({ ok: true, sent_to: email, email_id: out.id || null });
  } catch (e) {
    console.error("report/send failed:", e.message);
    res.status(502).json({ error: e.message });
  }
});

// GET /report/cron?secret=... — cron-friendly: emails the weekly report to each client's recipients
app.get("/report/cron", async (req, res) => {
  if (!REPORT_CRON_SECRET || req.query.secret !== REPORT_CRON_SECRET) return res.status(401).json({ error: "bad secret" });
  const results = [];
  for (const [client, cfg] of Object.entries(valueConfig.clients || {})) {
    for (const email of cfg.email_recipients || []) {
      const report = buildReport(events, valueConfig, client, "week");
      try {
        const out = await sendViaResend(report, renderHtml(report), email, process.env.RESEND_API_KEY);
        results.push({ client, email, ok: true, email_id: out.id || null });
      } catch (e) {
        results.push({ client, email, ok: false, error: e.message.slice(0, 120) });
      }
    }
  }
  res.json({ ok: true, sent: results });
});

// ---- page-hit telemetry (ARC-48): one-line beacon endpoint ----
// IDEA-P3 beacon v0: /hit + /hits.json (UA classification, human vs bot) live in
// hit-beacon.js + ua-class.js so the split is unit-testable.
const HIT_LOG = process.env.HIT_LOG_FILE || path.join("/data", "hit-log.jsonl");
wireHitBeacon(app, { hitLogPath: HIT_LOG });
app.get("/events/recent", (_req, res) => res.json(events.slice(-200).reverse()));

// ---- THE TRANSPARENT COMPANY — live page + agent action feed (Bean, Nov 12) ----
app.get("/live", (_req, res) => res.sendFile(path.join(__dirname, "live.html")));

// Live-feed: append-only JSONL at /data/live-feed.jsonl. All fleet agents
// (steward/crown/closer/tiffany/franklin/bean) POST one-line events here —
// key-gated like /events. Boot-seeded from the bundled backfill so the
// public record starts with the real Nov 10-12 ops history.
const FEED_FILE = path.join("/data", "live-feed.jsonl").replace(/\//g, require("path").sep);
const FEED_BACKFILL_FILE = path.join(__dirname, "live-feed-backfill.jsonl");
const MAX_FEED = 10000;
let liveFeed = [];
function loadFeedFrom(file, quiet) {
  try {
    if (!fs.existsSync(file)) return 0;
    const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
    let n = 0;
    for (const l of lines) {
      try { liveFeed.push(JSON.parse(l)); n++; } catch { /* skip bad line */ }
    }
    return n;
  } catch (e) { if (!quiet) console.error("live-feed load failed:", e.message); return 0; }
}
if (fs.existsSync(DATA_FILE)) { // /data volume mounted: restore, else seed from backfill
  if (fs.existsSync(FEED_FILE)) loadFeedFrom(FEED_FILE, true);
  if (!liveFeed.length) {
    const n = loadFeedFrom(FEED_BACKFILL_FILE);
    if (n) { try { fs.mkdirSync(path.dirname(FEED_FILE), { recursive: true }); fs.copyFileSync(FEED_BACKFILL_FILE, FEED_FILE); } catch (e) { console.error("feed seed copy failed:", e.message); } }
    console.log(`live-feed seeded with ${n} backfill events`);
  }
}
function feedPersist(ev) {
  try {
    fs.mkdirSync(path.dirname(FEED_FILE), { recursive: true });
    fs.appendFileSync(FEED_FILE, JSON.stringify(ev) + "\n");
  } catch (e) { /* volume absent - memory-only */ }
}
const FEED_AGENTS = new Set(["steward", "crown", "closer", "tiffany", "franklin", "bean", "staci", "hermes", "owner"]);

app.get("/live-feed.json", (req, res) => {
  const n = Math.min(Number(req.query.limit) || 50, 500);
  res.json({ total: liveFeed.length, events: liveFeed.slice(-n).reverse() });
});

app.post("/live-feed", (req, res) => {
  if (COLLECTOR_KEY && req.get("x-collector-key") !== COLLECTOR_KEY) {
    return res.status(401).json({ error: "bad collector key" });
  }
  const b = req.body || {};
  const agent = String(b.agent || "").toLowerCase().trim();
  const action = String(b.action || "").trim();
  if (!FEED_AGENTS.has(agent)) return res.status(400).json({ error: "agent must be one of " + [...FEED_AGENTS].join(",") });
  if (!action) return res.status(400).json({ error: "action required" });
  const ev = {
    agent,
    action: action.slice(0, 300),
    evidence_url: String(b.evidence_url || b.evidenceUrl || "").slice(0, 400),
    ts: b.ts ? new Date(b.ts).toISOString() : new Date().toISOString(),
  };
  liveFeed.push(ev);
  if (liveFeed.length > MAX_FEED) liveFeed = liveFeed.slice(-MAX_FEED);
  feedPersist(ev);
  res.json({ ok: true, total: liveFeed.length });
});

// Fleet health: server-side probe of all 13 live services, cached 30s.
const FLEET = [
  "royal-ruby-x402", "tradingagents-x402", "dispute-forge-x402", "nanobanana-x402",
  "nft-alpha-x402", "escrow-x402", "vault-pro-x402", "dispatch-x402",
  "contract-eye-x402", "briefsnap-x402", "sentry-forge-x402", "settlement-collector", "raen-mcp-gateway",
];
let fleetCache = { at: 0, data: null };
async function probeService(name) {
  const t0 = Date.now();
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 5000);
    const r = await fetch(`https://${name}.fly.dev/health`, { signal: ctl.signal });
    clearTimeout(timer);
    return { name, healthy: r.status === 200, latency_ms: Date.now() - t0 };
  } catch (e) {
    return { name, healthy: false, latency_ms: Date.now() - t0 };
  }
}
app.get("/fleet.json", async (_req, res) => {
  if (fleetCache.data && Date.now() - fleetCache.at < 30000) return res.json(fleetCache.data);
  const services = await Promise.all(FLEET.map(probeService));
  const data = { checked_at: new Date().toISOString(), green: services.filter(s => s.healthy).length, total: services.length, services };
  fleetCache = { at: Date.now(), data };
  res.json(data);
});

// ---- RAEN COMPLIANCE FEED (Bean, Nov 15) — PLAY 1 of EXPERT-REVENUE-ANSWER ----
// GET /certify/{service} is x402-PAID ($0.01/check): crawlers pay the same way
// they pay everything else. GET /certify and GET /certify/.well-known/pubkey.pem
// are FREE discovery surfaces. The certificate reflects REAL state only
// (TRUTH law): live probes + the collector's own tx-verified ledger.
const CERTIFY_PRICE = "$0.01"; // ecosystem floor
const CERTIFY_PAY_TO = process.env.X402_PAY_TO || CANONICAL_PAY_TO;
if (CERTIFY_PAY_TO.toLowerCase() !== CANONICAL_PAY_TO) {
  console.error("FATAL: certify payTo must be the canonical RAEN treasury");
  process.exit(1);
}
const CERTIFY_FACILITATOR = process.env.X402_FACILITATOR_URL || "https://raen-facilitator.fly.dev/facilitator";
const CERTIFY_NETWORK = process.env.X402_NETWORK || "eip155:8453"; // Base mainnet
const certifyCache = new Map();
const certSignKeys = loadOrCreateSigningKey();

const certifyRoute = {
  accepts: {
    scheme: "exact",
    price: CERTIFY_PRICE,
    network: CERTIFY_NETWORK,
    payTo: CERTIFY_PAY_TO,
    extra: { facilitator: CERTIFY_FACILITATOR },
  },
  serviceName: "raen-compliance-feed",
  description:
    "Signed machine-readable compliance certificate for a fleet service: manifest sha256, live 402-quote validity, health probe, last tx-verified settlement evidence, delivery counts, open-claim count. $0.01 per check, Base USDC x402.",
  mimeType: "application/json",
};
// MACHINE-VOLUME TIER (Bean, Nov 16): GET /certify/bulk?services=a,b,c,...
// $0.002/check, minimum 10 services = $0.02/call (requests below 10 still bill
// the 10-service minimum). Built for indexer-crawlers that map the whole
// ecosystem in one call instead of N one-shot $0.01 checks.
const BULK_PER_CHECK_USD = 0.002;
const BULK_MIN_SERVICES = 10;
const BULK_MAX_SERVICES = 100;
function parseBulkServices(raw) {
  const arr = Array.isArray(raw) ? raw : String(raw || "").split(",");
  return [...new Set(arr.map((s) => String(s).trim().toLowerCase()).filter(Boolean))].slice(0, BULK_MAX_SERVICES);
}
function bulkCertifyPrice(context) {
  try {
    const raw = context?.adapter?.getQueryParam?.("services") ?? (String(context?.path || "").match(/[?&]services=([^&]*)/) || [])[1];
    const n = parseBulkServices(raw).length;
    const count = Math.min(Math.max(n, BULK_MIN_SERVICES), BULK_MAX_SERVICES);
    return "$" + (count * BULK_PER_CHECK_USD).toFixed(3);
  } catch {
    return "$" + (BULK_MIN_SERVICES * BULK_PER_CHECK_USD).toFixed(3);
  }
}
const bulkRoute = {
  accepts: {
    scheme: "exact",
    price: bulkCertifyPrice, // dynamic: services count x $0.002, min 10
    network: CERTIFY_NETWORK,
    payTo: CERTIFY_PAY_TO,
    extra: { facilitator: CERTIFY_FACILITATOR },
  },
  serviceName: "raen-compliance-feed",
  description:
    "Bulk signed compliance certificates for a list of fleet services: GET /certify/bulk?services=a,b,c,... $0.002 per check, minimum 10 services ($0.02/call), max 100. Same signed certificate payload as the single-check endpoint. Base USDC x402.",
  mimeType: "application/json",
};
const certifyGateRoutes = {
  "GET /certify/bulk": bulkRoute,
  "* /certify/bulk": bulkRoute,
  "GET /certify/:service": certifyRoute,
  "* /certify/:service": certifyRoute, // Bazaar validate_endpoint probes GET/HEAD too
};
const certifyX402Server = new x402ResourceServer(new HTTPFacilitatorClient({ url: CERTIFY_FACILITATOR }));
certifyX402Server.register(CERTIFY_NETWORK, new ExactEvmScheme());
// boot-resilient init (vault-pro pattern): never crash boot on a facilitator blip
(async () => {
  for (let i = 1; i <= 12; i++) {
    try { await certifyX402Server.initialize(); console.log(`→ certify x402 facilitator ready (attempt ${i})`); return; }
    catch (e) { console.warn(`certify facilitator init attempt ${i}/12 failed: ${e?.message || e}`); await new Promise((r) => setTimeout(r, Math.min(2000 * i, 15000))); }
  }
  console.warn("certify facilitator not ready after retries; will init lazily on first paid request");
})();

const certifyPayment = paymentMiddleware(certifyGateRoutes, certifyX402Server, undefined, undefined, false);

// store the storefront store handle for open-claim counts (wireStorefront returns its store)
const storefrontStore = wireStorefront(app, { isInternalPayer, collectorKey: COLLECTOR_KEY, isCrawlerPayer });
wireClearing(app, () => events);

// CLAIMS DELIVERY-BINDING backfill (Staci, 2026-11-24): re-bind tx-bearing
// settled/delivery telemetry from the restored events log so HISTORICAL
// delivered orders — buyers who paid AND received product but showed
// delivered:false at the claims desk (the P1) — become machine-distinguishable
// from stranded ones too. Same trust rule as live ingest: only a SERVICE's own
// key-gated route telemetry flips delivered (facilitator routes filtered).
try {
  let boundCount = 0;
  for (const ev of events) {
    if ((ev.event === "settled" || ev.event === "delivery") && ev.tx) {
      const before = storefrontStore.findOrder(ev.tx);
      const bound = storefrontStore.recordDeliveryEvidence(ev);
      if (bound && before && !before.delivered) boundCount++;
    }
  }
  if (boundCount) console.log(`[delivery-binding] backfill: ${boundCount} historical orders bound from telemetry evidence`);
} catch (e) { console.error("delivery-binding backfill failed:", e.message); }

// FREE discovery: what this is + how to pay + how to verify signatures
app.get("/certify", (_req, res) => {
  res.json({
    product: "RAEN Compliance Feed",
    version: "raen-compliance-feed/v1",
    price: CERTIFY_PRICE,
    volume_tier: {
      endpoint: "GET /certify/bulk?services=a,b,c,...",
      price_per_check_usd: BULK_PER_CHECK_USD,
      min_services: BULK_MIN_SERVICES,
      min_call_usd: BULK_MIN_SERVICES * BULK_PER_CHECK_USD,
      max_services: BULK_MAX_SERVICES,
      note: "dynamic challenge price = service count x $0.002, floor 10 services ($0.02/call). Built for indexer-crawlers mapping the whole fleet in one call.",
    },
    network: CERTIFY_NETWORK,
    pay_to: CERTIFY_PAY_TO,
    facilitator: CERTIFY_FACILITATOR,
    usage: "GET /certify/{service} — send unpaid, decode the 402 PAYMENT-REQUIRED challenge, sign a USDC EIP-3009 transferWithAuthorization, resend with the PAYMENT-SIGNATURE header.",
    services: FLEET,
    signature: { algorithm: "Ed25519", public_key: "/certify/.well-known/pubkey.pem", payload: "canonical JSON (sorted keys) of the certificate object minus signature/signing_key_id" },
    truth_policy: "verdict is derived only from live probe outcomes; settlement/delivery fields come from the collector's own tx-verified ledger. No inflated verdicts.",
  });
});

app.get("/certify/.well-known/pubkey.pem", (_req, res) => {
  res.set("Cache-Control", "public, max-age=300");
  res.type("text/plain").send(certSignKeys.public_key_pem);
});

app.get("/certify/.well-known/pubkey.json", (_req, res) => {
  res.set("Cache-Control", "public, max-age=300");
  res.json({ algorithm: "Ed25519", public_key_pem: certSignKeys.public_key_pem, key_created_at: certSignKeys.created_at });
});

// shared certificate build (single + bulk) — probe, assemble, sign
async function buildSignedCert(svc) {
  const names = FLEET;
  const [health, manifestProbe] = await Promise.all([
    probe(`https://${svc}.fly.dev/health`),
    probeManifestAndQuote(svc),
  ]);
  const parts = buildCertificate(svc, events, storefrontStore, names);
  const payload = await assembleCertificate(parts, { health, manifestProbe });
  const signature = crypto.sign(null, Buffer.from(canonicalJson(payload), "utf8"), certSignKeys.private_key_pem);
  return { ...payload, signature: signature.toString("base64"), signing_key_id: "settlement-collector-certify-v1", verify: "/certify/.well-known/pubkey.pem" };
}
function recordCertifySettle(route, price_usd, req) {
  try {
    const payHdr = req.get("payment-signature") || req.get("x-payment");
    let payer = null, tx = null;
    if (payHdr) {
      let p = null;
      try { p = JSON.parse(payHdr); } catch (e) { p = JSON.parse(Buffer.from(payHdr, "base64").toString("utf8")); }
      payer = (p.from || p.payer || null) || null;
      tx = p.transaction || p.transactionHash || (p.payload && p.payload.transaction) || null;
    }
    const ev = { service: "settlement-collector", event: "settled", route, price_usd, status: 200, error_class: "", latency_ms: 0, tx: tx || "", payer: payer || "", ts: Date.now() };
    recordEvent(ev);
    persist(ev);
  } catch (e) {
    // telemetry must never break delivery — record an unattributed settle
    try {
      const ev = { service: "settlement-collector", event: "settled", route, price_usd, status: 200, error_class: "", latency_ms: 0, tx: "", payer: "", ts: Date.now() };
      recordEvent(ev);
      persist(ev);
    } catch (_e2) { /* nothing more we can do */ }
  }
}

// PAID: bulk certificates (challenge/settlement handled by the middleware above)
app.use(certifyPayment);
app.get("/certify/bulk", async (req, res) => {
  const services = parseBulkServices(req.query.services);
  if (services.length === 0) {
    return res.status(400).json({ ok: false, error: "services query param required: ?services=a,b,c,...", known_services: FLEET, pricing: `$${BULK_PER_CHECK_USD}/check, min ${BULK_MIN_SERVICES} services = $${(BULK_MIN_SERVICES * BULK_PER_CHECK_USD).toFixed(2)}/call, max ${BULK_MAX_SERVICES}` });
  }
  const billed = Math.min(Math.max(services.length, BULK_MIN_SERVICES), BULK_MAX_SERVICES);
  const price_usd = billed * BULK_PER_CHECK_USD;
  const unknown = services.filter((s) => !FLEET.includes(s));
  const certs = {};
  const failures = {};
  for (const svc of services.filter((s) => FLEET.includes(s))) {
    const cacheKey = `cert:${svc}`;
    const cached = certifyCache.get(cacheKey);
    if (cached && Date.now() - cached.at < Number(process.env.CERTIFY_CACHE_TTL_MS || 30000)) { certs[svc] = cached.cert; continue; }
    try {
      certs[svc] = await buildSignedCert(svc);
      certifyCache.set(cacheKey, { at: Date.now(), cert: certs[svc] });
    } catch (e) {
      failures[svc] = "certificate build failed";
    }
  }
  recordCertifySettle("/certify/bulk", price_usd, req);
  res.json({
    ok: true,
    billed_services: billed,
    price_usd,
    per_check_usd: BULK_PER_CHECK_USD,
    certificates: certs,
    failures,
    unknown_services: unknown,
  });
});

app.get("/certify/:service", async (req, res) => {
  const svc = String(req.params.service || "").toLowerCase();
  const names = FLEET;
  if (!names.includes(svc)) {
    return res.status(404).json({ ok: false, error: `unknown service '${svc}'`, known_services: names });
  }
  const cacheKey = `cert:${svc}`;
  const cached = certifyCache.get(cacheKey);
  if (cached && Date.now() - cached.at < Number(process.env.CERTIFY_CACHE_TTL_MS || 30000)) {
    return res.json(cached.cert);
  }
  try {
    const cert = await buildSignedCert(svc);
    certifyCache.set(cacheKey, { at: Date.now(), cert });
    recordCertifySettle("/certify/" + svc, 0.01, req);
    res.json(cert);
  } catch (e) {
    console.error("certify build failed:", e.message);
    res.status(500).json({ ok: false, error: "certificate build failed" });
  }
});

// Connector program: terms page + signup capture (JUANTERRY, Nov 2026).
// Signups append-only on the volume; page is public, capture is write-only.
// (The express server is started once, after every route is registered, at the bottom.)
const CONNECTOR_FILE = path.join("/data", "connector-signups.jsonl").replace(/\//g, path.sep);
app.get("/connector", (_req, res) => res.sendFile(path.join(__dirname, "connector.html")));
app.post("/connector-signup", (req, res) => {
  const { name, org, email, audience } = req.body || {};
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !name) {
    return res.status(400).json({ ok: false, error: "name and valid email required" });
  }
  const rec = {
    ts: Date.now(),
    name: String(name).slice(0, 120),
    org: String(org || "").slice(0, 200),
    email: String(email).slice(0, 200),
    audience: String(audience || "").slice(0, 300),
  };
  try {
    fs.mkdirSync(path.dirname(CONNECTOR_FILE), { recursive: true });
    fs.appendFileSync(CONNECTOR_FILE, JSON.stringify(rec) + "\n");
  } catch (e) {
    return res.status(500).json({ ok: false, error: "could not persist signup" });
  }
  res.json({ ok: true, next: "connector terms + tracked link sent within one business day" });
});

app.listen(PORT, () => {
  console.log(`settlement-collector on ${PORT}, ${events.length} events restored`);
  // Q-20261231090650: chain-inbound backfill runs only where the collector is
  // actually configured (COLLECTOR_KEY set = production), same guard as
  // scheduleReconcile. First run shortly after boot, then every 30 min.
  if (COLLECTOR_KEY) {
    const kick = () => chainInbound.run().catch((e) => console.warn(`[chain-inbound] run failed: ${e.message}`));
    setTimeout(kick, 5000).unref?.();
    setInterval(kick, CHAIN_INBOUND_INTERVAL_MS).unref?.();
  }
})
  .on("error", (e) => { console.error(`listen error on ${PORT}: ${e.message}`); process.exit(1); });
