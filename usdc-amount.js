// usdc-amount.js — canonical USDC amount + ERC-20 Transfer log decoding.
//
// Q-20261216182925-2 (2026-12-16): settlement-collector recorded nft-alpha tx
// 0x729dae8e80ca92a2413472366d1449ffd9ec9405a39773eff6bff5e1db542957 as amount 0.
// The service's telemetry for /api/collection-intel carried no price (the route
// was missing from its priceMap), so the collector stored 0; the chain receipt
// carries a 6-decimal USDC Transfer of 5000 atoms = 0.005 USDC. Revenue amounts
// must come from the on-chain Transfer value, not from a service list price.
//
// All USDC arithmetic here is BigInt/atomic (6 decimals). Never parse a log's
// `data` as a plain number: 0x...1388 means 5000 atoms = 0.005 USDC.
"use strict";

const USDC_ADDRESS = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"; // native USDC on Base
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const USDC_DECIMALS = 6;
const USDC_ATOMS_PER_USD = 1000000n;

function strip0x(s) {
  return String(s || "").trim().replace(/^0x/i, "");
}

// Convert an atomic amount as it appears in a Transfer log `data` field (or an
// integer BigInt/number/string) into a non-negative BigInt of USDC atoms.
//   "0x0000...1388" -> 5000n
//   "0x1388"       -> 5000n
//   "0x" / ""      -> 0n
//   "5000"         -> 5000n (decimal atoms)
//   5000n           -> 5000n
function toAtomic(value) {
  if (typeof value === "bigint") {
    if (value < 0n) throw new Error("USDC atomic amount must be non-negative");
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0 || !Number.isInteger(value)) {
      throw new Error(`invalid USDC atomic amount: ${value}`);
    }
    return BigInt(value);
  }
  if (value == null) return 0n;
  const s = String(value).trim();
  if (s === "" || /^0x$/i.test(s)) return 0n;
  if (/^0x[0-9a-f]+$/i.test(s)) return BigInt(s);
  if (/^[0-9]+$/.test(s)) return BigInt(s);
  throw new Error(`invalid USDC atomic amount: ${s.slice(0, 80)}`);
}

// Exact atomic -> USD conversion using decimal string formatting (no float
// rounding in the division). 5000n -> 0.005, 7021n -> 0.007021, 0n -> 0.
function atomicToDecimalString(value) {
  const a = toAtomic(value);
  const whole = a / USDC_ATOMS_PER_USD;
  const frac = (a % USDC_ATOMS_PER_USD).toString().padStart(USDC_DECIMALS, "0");
  return `${whole.toString()}.${frac}`;
}

function atomicToUsd(value) {
  return Number(atomicToDecimalString(value));
}

function usdToAtomic(usd) {
  const n = Number(usd);
  if (!Number.isFinite(n) || n < 0) throw new Error(`invalid USD amount: ${usd}`);
  return BigInt(Math.round(n * 1e6));
}

// Parse a USD-denominated price value (telemetry price_usd / manifest price).
// Handles numbers, decimal strings ("0.005", "$0.005", "0.005 USDC") and a
// hex-encoded ATOMIC value ("0x1388" = 5000 atoms = 0.005). Missing/garbage
// becomes 0 (never NaN), matching the collector's existing price_usd contract.
function parseUsdAmount(value) {
  if (value == null) return 0;
  if (typeof value === "bigint") return atomicToUsd(value);
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : 0;
  if (typeof value !== "string") return 0;
  const s = value.trim();
  if (!s) return 0;
  if (/^0x[0-9a-f]+$/i.test(s)) {
    try { return atomicToUsd(toAtomic(s)); } catch { return 0; }
  }
  // NOTE: usdc must precede usd in the alternation — /usd|usdc/ matches the
  // "USD" prefix of "USDC" and leaves a trailing "C" ("0.005 USDC" -> "0.005C"
  // -> 0). Found by test-usdc-crawler.sim.js (Q-20261216182925-2).
  const cleaned = s.replace(/[$,\s]/g, "").replace(/usdc|usd/gi, "");
  if (!/^\d+(\.\d+)?$/.test(cleaned)) return 0;
  const n = Number(cleaned);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function topicAddress(topic) {
  const h = strip0x(topic).toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(h)) return null;
  return "0x" + h.slice(24);
}

// Decode one raw receipt log into a USDC Transfer record, or null when the log
// is not a USDC Transfer (e.g. the EIP-3009 AuthorizationUsed log that shares
// the tx and has data "0x"). Options: { to, from } filter (case-insensitive).
function decodeUsdcTransferLog(log, opts = {}) {
  if (!log || typeof log !== "object") return null;
  if (log.removed === true) return null;
  if (String(log.address || "").toLowerCase() !== USDC_ADDRESS) return null;
  const topics = Array.isArray(log.topics) ? log.topics : [];
  if (topics.length < 3) return null;
  if (String(topics[0]).toLowerCase() !== TRANSFER_TOPIC) return null;
  const from = topicAddress(topics[1]);
  const to = topicAddress(topics[2]);
  if (!from || !to) return null;
  const wantTo = opts.to ? String(opts.to).toLowerCase() : null;
  const wantFrom = opts.from ? String(opts.from).toLowerCase() : null;
  if (wantTo && to !== wantTo) return null;
  if (wantFrom && from !== wantFrom) return null;
  const atomic = toAtomic(log.data);
  return {
    token: USDC_ADDRESS,
    from,
    to,
    amount_atomic: atomic.toString(),
    amount_usd: atomicToUsd(atomic),
    amount_decimal: atomicToDecimalString(atomic),
    transaction_hash: String(log.transactionHash || "").toLowerCase(),
    block_number: log.blockNumber ? Number(BigInt(log.blockNumber)) : null,
    log_index: log.logIndex ? Number(BigInt(log.logIndex)) : null,
  };
}

function findUsdcTransfer(logs, opts = {}) {
  if (!Array.isArray(logs)) return null;
  for (const lg of logs) {
    const decoded = decodeUsdcTransferLog(lg, opts);
    if (decoded) return decoded;
  }
  return null;
}

function receiptLogs(receipt) {
  if (!receipt || typeof receipt !== "object") return [];
  if (Array.isArray(receipt.logs)) return receipt.logs;
  if (receipt.result && Array.isArray(receipt.result.logs)) return receipt.result.logs;
  return [];
}

function decodeReceiptTransfer(receipt, opts = {}) {
  return findUsdcTransfer(receiptLogs(receipt), opts);
}

module.exports = {
  USDC_ADDRESS,
  TRANSFER_TOPIC,
  USDC_DECIMALS,
  USDC_ATOMS_PER_USD,
  toAtomic,
  atomicToUsd,
  atomicToDecimalString,
  usdToAtomic,
  parseUsdAmount,
  decodeUsdcTransferLog,
  findUsdcTransfer,
  decodeReceiptTransfer,
};
