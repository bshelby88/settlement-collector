// chain-truth.js — authoritative settled amounts for every revenue surface.
// CROWN 2026-11-26 (backlog LEDGER-AMOUNT-CHAIN-DRIFT, P1).
//
// Telemetry reports the LIST price quoted at challenge time. The money truth is
// the ERC-20 Transfer value in the on-chain receipt (chain = money truth). Where
// a reconciliation proved the two diverge, a chain-verified correction overrides
// the telemetry figure everywhere revenue is published: /ledger.json, /stats,
// /certify settlement evidence, and client value-ledger reports.
//
// Seed evidence: FRANKLIN chain-truth reconciliation 2026-11-22
// (ops/franklin-work-20261122/reconcile-results.json), independently re-verified
// 2026-11-26 by CROWN via eth_getTransactionReceipt on base-rpc.publicnode.com:
// both contract-eye /api/analyze-contract receipts carried a 0.05 USDC Transfer
// to the canonical treasury while telemetry recorded $1.00.

const fs = require("fs");
const path = require("path");
const { parseUsdAmount, atomicToUsd } = require("./usdc-amount");
const CORR_FILE = path.join("/data", "chain-corrections.json").replace(/\//g, path.sep);

const SEED = {
  // Q-20261216182925-2 (2026-12-16): nft-alpha /api/collection-intel settlement.
  // Telemetry carried no price for that route (missing from nft-alpha priceMap),
  // so the collector stored 0. Base receipt log 1 is a USDC Transfer of
  // 0x...1388 = 5000 atoms = 0.005 USDC to the canonical treasury; the live 402
  // challenge quoted accepts.amount "5000". Fixture: fixtures/nft-alpha-tx-0x729dae8e.receipt.json.
  "0x729dae8e80ca92a2413472366d1449ffd9ec9405a39773eff6bff5e1db542957": {
    amount_usd: 0.005, block: 70542265,
    evidence: "Base receipt (base-rpc.publicnode.com) USDC Transfer 0x1388 = 5000 atoms = 0.005 USDC to canonical 0x9b8a27e03ceba490953cda8ab1291c0e13baf72f; 402 challenge amount 5000; telemetry price_usd was 0 (route missing from nft-alpha priceMap) (verified 2026-12-16; Q-20261216182925-2)",
  },
  "0xc1258329d3e99bc3f452a6a2df2a9bccd68f19c3f39514dc5dd827a19c759f63": {
    amount_usd: 0.05, block: 60293436,
    evidence: "receipt base-rpc.publicnode.com: 0.05 USDC Transfer to canonical treasury; telemetry said $1.00 (reconciled 2026-11-22, re-verified CROWN 2026-11-26)",
  },
  "0xfad918310b7af50355d6a7e5c752af85707b66e8f705d51d12fbaebcb5ec9f66": {
    amount_usd: 0.05, block: 60292235,
    evidence: "receipt base-rpc.publicnode.com: 0.05 USDC Transfer to canonical treasury; telemetry said $1.00 (reconciled 2026-11-22, re-verified CROWN 2026-11-26)",
  },
};

let corrections = { ...SEED };
try {
  if (fs.existsSync(CORR_FILE)) {
    const saved = JSON.parse(fs.readFileSync(CORR_FILE, "utf8"));
    if (saved && typeof saved === "object" && !Array.isArray(saved)) {
      corrections = { ...SEED, ...saved }; // seed cannot be silently overwritten away
    }
  }
} catch (e) { console.error("chain-truth load failed:", e.message); }

const norm = (tx) => String(tx || "").toLowerCase();

function chainCorrection(e) {
  if (!e || !e.tx) return null;
  return corrections[norm(e.tx)] || null;
}

// Every revenue aggregation must call this, never e.price_usd directly.
// Order of truth: receipt-verified correction > telemetry price_usd (parsed
// safely: "$0.005", "0.005" and "0x1388" all resolve) > on-chain amount_atomic.
function settledAmount(e) {
  if (!e) return 0;
  const c = chainCorrection(e);
  if (c && Number.isFinite(Number(c.amount_usd))) return Number(c.amount_usd);
  const price = parseUsdAmount(e.price_usd);
  if (price > 0) return price;
  if (e.amount_atomic != null) {
    try { return atomicToUsd(e.amount_atomic); } catch { /* fall through */ }
  }
  return 0;
}

// True when an event's amount came from the Base receipt / Transfer log rather
// than from service list-price telemetry: either a manual chain correction
// exists for its tx, or the event was recorded by the chain scanner itself
// (chain-inbound-runner sets source="chain-scan" and
// amount_source="chain-verified-receipt").
function isChainSourced(e) {
  if (!e) return false;
  if (chainCorrection(e)) return true;
  return e.amount_source === "chain-verified-receipt" || e.source === "chain-scan";
}

function listCorrections() {
  return JSON.parse(JSON.stringify(corrections));
}

// Key-gated ops write: record a receipt-verified amount for a tx without a deploy.
function setCorrection(tx, amount_usd, evidence) {
  const t = norm(tx);
  if (!/^0x[0-9a-f]{64}$/.test(t)) return { ok: false, error: "tx must be 0x + 64 hex chars" };
  const amt = Number(amount_usd);
  if (!Number.isFinite(amt) || amt < 0) return { ok: false, error: "amount_usd must be a non-negative number" };
  corrections[t] = {
    amount_usd: amt,
    evidence: String(evidence || "").slice(0, 300),
    at: Date.now(),
  };
  try {
    fs.mkdirSync(path.dirname(CORR_FILE), { recursive: true });
    fs.writeFileSync(CORR_FILE, JSON.stringify(corrections, null, 2));
  } catch (e) {
    console.error("chain-truth persist failed:", e.message);
  }
  return { ok: true, tx: t, amount_usd: amt };
}

module.exports = { settledAmount, chainCorrection, setCorrection, listCorrections, isChainSourced };
