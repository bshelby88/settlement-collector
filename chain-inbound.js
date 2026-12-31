// chain-inbound.js — chain-side inbound scan for the treasury's USDC payTo address.
//
// Q-20261231090650 (Audit D 2026-12-31): /ledger.json is built from service
// telemetry, so a payment to any service that does not report a settled event
// (e.g. a worker without settlement telemetry) was invisible to the ledger:
// 34 inbound transfers since the 2026-12-16 register had no event at all.
//
// Blockscout is behind a browser challenge and public RPCs cap eth_getLogs at
// 50,000 blocks, so the scan pages eth_getLogs over USDC Transfer logs filtered
// by `to` = payee, in chunks, and aggregates per transaction.
//
// Pure functions only (no network): index.js supplies rpcFn = baseRpc.
"use strict";

const { USDC_ADDRESS, TRANSFER_TOPIC, decodeUsdcTransferLog, atomicToUsd } = require("./usdc-amount");

const DEFAULT_CHUNK_BLOCKS = 50000; // base-rpc.publicnode.com: "exceed maximum block range: 50000"

function topicForAddress(addr) {
  const h = String(addr || "").toLowerCase().replace(/^0x/, "");
  if (!/^[0-9a-f]{40}$/.test(h)) throw new Error("bad address: " + addr);
  return "0x" + "0".repeat(24) + h;
}

// Aggregate decoded USDC Transfer logs into one row per transaction:
// { tx, block, ts (ms or null), payer, amount_atomic, amount_usd }
// Only transfers whose `to` is the payee are kept; amounts sum when a tx carries
// more than one Transfer log to the payee; `payer` is the sender of the first one.
function aggregateInbound(logs, { payee } = {}) {
  const wantTo = String(payee || "").toLowerCase();
  const byTx = new Map();
  for (const lg of logs || []) {
    const t = decodeUsdcTransferLog(lg, wantTo ? { to: wantTo } : {});
    if (!t || !/^0x[0-9a-f]{64}$/.test(t.transaction_hash)) continue;
    const atomic = BigInt(t.amount_atomic);
    if (atomic <= 0n) continue;
    let row = byTx.get(t.transaction_hash);
    if (!row) {
      let ts = null;
      if (lg.blockTimestampMs != null) {
        try { ts = Number(BigInt(lg.blockTimestampMs)); } catch { ts = null; }
      } else if (lg.blockTimestamp != null) {
        try { ts = Number(BigInt(lg.blockTimestamp)) * 1000; } catch { ts = null; }
      }
      row = {
        tx: t.transaction_hash,
        block: t.block_number,
        ts,
        payer: t.from,
        amount_atomic: "0",
        amount_usd: 0,
      };
      byTx.set(t.transaction_hash, row);
    }
    const sum = BigInt(row.amount_atomic) + atomic;
    row.amount_atomic = sum.toString();
    row.amount_usd = atomicToUsd(sum);
    if (t.block_number != null && (row.block == null || t.block_number < row.block)) row.block = t.block_number;
  }
  return [...byTx.values()].sort((a, b) => ((a.block || 0) - (b.block || 0)) || a.tx.localeCompare(b.tx));
}

// Scan [fromBlock, toBlock] in chunks of `chunk` blocks and return per-tx rows.
// rpcFn(method, params) resolves with the JSON-RPC `result` (throws on RPC error).
async function scanInbound({ rpcFn, fromBlock, toBlock, payee, chunk = DEFAULT_CHUNK_BLOCKS }) {
  if (typeof rpcFn !== "function") throw new Error("rpcFn required");
  const start = Number(fromBlock), end = Number(toBlock);
  const size = Math.max(1, Number(chunk) || DEFAULT_CHUNK_BLOCKS);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start) {
    return { rows: [], chunks: 0 };
  }
  const topic = topicForAddress(payee);
  const logs = [];
  let chunks = 0;
  for (let a = start; a <= end; a += size) {
    const b = Math.min(a + size - 1, end);
    const part = await rpcFn("eth_getLogs", [{
      fromBlock: "0x" + a.toString(16),
      toBlock: "0x" + b.toString(16),
      address: USDC_ADDRESS,
      topics: [TRANSFER_TOPIC, null, topic],
    }]);
    chunks++;
    if (Array.isArray(part)) logs.push(...part);
  }
  return { rows: aggregateInbound(logs, { payee }), chunks };
}

// Binary search the first block whose timestamp is >= tsMs.
// getBlock(ref) resolves with a block object ({ number, timestamp }) or null.
async function blockAtTimestamp(getBlock, tsMs) {
  if (typeof getBlock !== "function") throw new Error("getBlock required");
  const head = await getBlock("latest");
  if (!head) throw new Error("no head block");
  const headNum = Number(BigInt(head.number));
  const headTs = Number(BigInt(head.timestamp)) * 1000;
  if (tsMs >= headTs) return headNum;
  let lo = 0, hi = headNum;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const b = await getBlock("0x" + mid.toString(16));
    if (!b) { lo = mid + 1; continue; }
    const t = Number(BigInt(b.timestamp)) * 1000;
    if (t < tsMs) lo = mid + 1; else hi = mid;
  }
  return lo;
}

// Coverage summary for /ledger.json (Q-20261216182925).
// The chain-inbound scan records Base USDC transfers to the payee from `start_block`
// forward. Transfers before start_block are only in the ledger when a service emitted
// telemetry, so totals are a FLOOR before `start_block`: expose that boundary to every
// reader instead of letting the ledger look all-time (the 2026-12-16 register found
// 35 pre-register transfers / 0.276123 USDC with no collector event).
function chainCoverage(state) {
  const st = state || {};
  const n = (v) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
  const start = n(st.start_block);
  const last = n(st.last_scanned_block);
  const note = start == null
    ? "Chain-inbound scan has not started: the ledger is telemetry-only and totals are a FLOOR (older inbound transfers without service telemetry are not counted)."
    : `Ledger is chain-complete for Base blocks >= ${start} (Base USDC Transfer logs to the payee, scanned through block ${last == null ? "?" : last}). Totals are a FLOOR for blocks before ${start}: older inbound transfers without service telemetry are not counted here. All-time chain inbound: RAEN/ops/SETTLEMENT-REGISTER.md.`;
  return {
    complete_from_block: start,
    last_scanned_block: last,
    updated_at: st.updated_at || null,
    recorded_total: Number(st.recorded_total) || 0,
    last_error: st.last_error || null,
    note,
  };
}

module.exports = { DEFAULT_CHUNK_BLOCKS, topicForAddress, aggregateInbound, scanInbound, blockAtTimestamp, chainCoverage };
