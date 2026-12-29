// payer-class.js — payer classification for settlement-collector. v2 (2026-11-23, bean).
// classifyPayer(payer, profiles, cfg) -> "internal" | "crawler" | "external" | "unattributed"
//   internal : payer in cfg.internal (AgentCash + canonical payTo + known fleet wallets)
//   crawler  : payer is on the manual crawler list (cfg.crawlers / crawler-wallets.json)
//               OR its on-chain USDC payee fan-out >= cfg.crawlerMinPayees (dust sprayers / indexers)
//   external : attributed, not internal, not a crawler
// profiles = { "<0xlower>": { distinct_payees, checked_at, window_blocks, scanned_blocks, complete } }
// Classification NEVER blocks on network. A LOW payee count from a PARTIAL scan is inconclusive:
// it is reported "external" but profile_known:false (cannot rule out an unsampled crawler).
//
// v2 FIX (verify-pass2 flagged flaw): the v1 default window of 400k blocks is only ~1.16 days at
// Base's ~345k blocks/day flashblock rate — far too short to profile a crawler's lifetime fan-out
// (the Nov-11 crawler 0xa1d1…1978 sprayed 4,127 settles over ~6 weeks). v2 widens the default to
// 5,000,000 blocks (~14.5 days), early-exits as soon as the crawler threshold is observed (fast for
// real sprayers), guards against the silent-empty eth_getLogs trap, and records scan coverage so a
// low count from a partial window is never mistaken for a confirmed non-crawler.
//
// Q-20261216182922 (2026-12-16): manual breadth-class crawler list is merged from
// crawler-wallets.json via crawler-wallets.js, so known dust-scatter payers classify
// as "crawler" even when their profile has not been sampled yet.
"use strict";

const CRAWLER_MIN_PAYEES = Number(process.env.CRAWLER_MIN_PAYEES || 5); // N: >=5 distinct payees
const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const DEFAULT_WINDOW_BLOCKS = 5000000; // ~14.5 days at ~345k blocks/day (Base flashblocks)

function classifyPayer(payer, profiles = {}, cfg = {}) {
  const internal = cfg.internal instanceof Set
    ? cfg.internal
    : new Set((cfg.internal || []).map((w) => String(w).toLowerCase()));
  const min = cfg.crawlerMinPayees || CRAWLER_MIN_PAYEES;
  const crawlerList = cfg.crawlers instanceof Set ? [...cfg.crawlers] : (cfg.crawlers || []);
  const manual = new Set(crawlerList.map((w) => String(typeof w === "string" ? w : (w && w.address) || "").toLowerCase()).filter(Boolean));
  if (!payer) return { class: "unattributed", profile_known: false };
  const p = String(payer).toLowerCase();
  if (internal.has(p)) return { class: "internal", profile_known: true };
  if (manual.has(p)) return { class: "crawler", profile_known: true, reason: "manual-list" };
  const prof = profiles[p];
  if (prof && prof.distinct_payees >= min) return { class: "crawler", profile_known: true, reason: `distinct_payees=${prof.distinct_payees}>=${min}` };
  // Below threshold: only a COMPLETE window scan confirms "not a crawler". A partial low count is
  // inconclusive -> external but profile_known:false (TRUTH: do not assert a negative from partial data).
  if (prof && prof.complete) return { class: "external", profile_known: true };
  return { class: "external", profile_known: false };
}

// Offline/async helper: count distinct USDC recipients for a payer via eth_getLogs (topic1 = payer).
// Public RPCs cap ranges, so it scans `windowBlocks` back in `step` chunks. Run from a cron, not per-request.
// rpcFn(method, params) must return the RESULT (array for getLogs). Throws on RPC error so a failed
// chunk is never silently counted as zero events (the log-scan false-clean trap).
async function fetchPayeeCount(payer, rpcFn, { windowBlocks = DEFAULT_WINDOW_BLOCKS, step = 9000, earlyExitAt = null, sleepMs = 0 } = {}) {
  const head = Number(BigInt(await rpcFn("eth_blockNumber", [])));
  const topicPayer = "0x" + "0".repeat(24) + String(payer).slice(2).toLowerCase();
  const min = earlyExitAt || CRAWLER_MIN_PAYEES;
  const payees = new Set();
  let scanned = 0, chunkErrors = 0;
  const sleep = (ms) => ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
  for (let to = head; to > head - windowBlocks; to -= step) {
    const fromBlock = "0x" + Math.max(0, to - step + 1).toString(16);
    const toBlock = "0x" + to.toString(16);
    let logs;
    try {
      logs = await rpcFn("eth_getLogs", [{ address: USDC, topics: [TRANSFER, topicPayer], fromBlock, toBlock }]);
    } catch (e) {
      chunkErrors++;
      if (chunkErrors > 5) throw new Error(`fetchPayeeCount: too many chunk errors (${chunkErrors}): ${String(e.message || e)}`);
      await sleep(6000); to += step; continue; // retry same chunk after backoff
    }
    if (!Array.isArray(logs)) { chunkErrors++; if (chunkErrors > 5) throw new Error("fetchPayeeCount: getLogs returned non-array (RPC error shape)"); await sleep(6000); to += step; continue; }
    for (const l of logs) { if (l && Array.isArray(l.topics) && l.topics[2]) payees.add("0x" + l.topics[2].slice(26).toLowerCase()); }
    scanned += step;
    // Early-exit: once the crawler threshold is observed we have enough to classify; no need to scan further.
    if (payees.size >= min) return { distinct_payees: payees.size, checked_at: Date.now(), window_blocks: windowBlocks, scanned_blocks: scanned, complete: false, early_exit: true };
    if (payees.size >= 50) return { distinct_payees: payees.size, checked_at: Date.now(), window_blocks: windowBlocks, scanned_blocks: scanned, complete: false, early_exit: true };
    if (sleepMs > 0) await sleep(sleepMs);
  }
  // Full window scanned without hitting the threshold -> a confirmed low fan-out (complete:true).
  return { distinct_payees: payees.size, checked_at: Date.now(), window_blocks: windowBlocks, scanned_blocks: scanned, complete: true, early_exit: false };
}

module.exports = { classifyPayer, fetchPayeeCount, CRAWLER_MIN_PAYEES, DEFAULT_WINDOW_BLOCKS };
