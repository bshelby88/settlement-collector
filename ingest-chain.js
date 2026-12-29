// ingest-chain.js — verified chain->ledger ingestion for settlements the service
// telemetry never saw or mispriced. resolveUsdcTransfer(tx) re-derives
// payer/amount/payee from the Base receipt (trusts nothing from the caller) by
// decoding the USDC Transfer log with usdc-amount.js.
//
// Q-20261216182925-2: the nft-alpha tx 0x729dae8e… was stored as 0 because the
// service telemetry omitted the price for /api/collection-intel. Decoding the
// receipt's Transfer log yields 5000 atoms = 0.005 USDC.
"use strict";

const { findUsdcTransfer } = require("./usdc-amount");

function unwrap(r) {
  if (r && typeof r === "object" && Object.prototype.hasOwnProperty.call(r, "result")) return r.result;
  return r;
}

async function resolveUsdcTransfer(tx, { rpcFn, payTo, minConf = 0 } = {}) {
  if (!/^0x[0-9a-fA-F]{64}$/.test(String(tx || ""))) throw new Error("bad tx");
  if (typeof rpcFn !== "function") throw new Error("rpcFn required");
  const txHash = String(tx).toLowerCase();
  const receipt = unwrap(await rpcFn("eth_getTransactionReceipt", [txHash]));
  if (!receipt) throw new Error("tx missing/failed");
  if (String(receipt.status || "").toLowerCase() !== "0x1") throw new Error("tx missing/failed");
  if (minConf > 0) {
    const head = Number(BigInt(unwrap(await rpcFn("eth_blockNumber", []))));
    if (head - Number(BigInt(receipt.blockNumber)) < minConf) throw new Error("insufficient confirmations");
  }
  const transfer = findUsdcTransfer(receipt.logs || [], payTo ? { to: payTo } : {});
  if (!transfer) throw new Error("no USDC transfer to payTo in tx");
  let ts = null;
  try {
    const blk = unwrap(await rpcFn("eth_getBlockByNumber", [receipt.blockNumber, false]));
    if (blk && blk.timestamp) ts = Number(BigInt(blk.timestamp)) * 1000;
  } catch { /* timestamp optional */ }
  return {
    tx: txHash,
    payer: transfer.from,
    payee: transfer.to,
    amount_atomic: transfer.amount_atomic,
    amount_usd: transfer.amount_usd,
    block: Number(BigInt(receipt.blockNumber)),
    block_hash: receipt.blockHash || null,
    ts,
  };
}

async function ingestTx(tx, { rpcFn, payTo, service = "royal-ruby", route = "/api/law-lookup", minConf = 10 } = {}) {
  const t = await resolveUsdcTransfer(tx, { rpcFn, payTo, minConf });
  return {
    service,
    event: "settled",
    route,
    status: 200,
    error_class: "",
    latency_ms: 0,
    price_usd: t.amount_usd,
    amount_atomic: t.amount_atomic,
    amount_source: "chain-verified-receipt",
    tx: t.tx,
    payer: t.payer,
    ts: t.ts || Date.now(), // chain time, not ingestion time
    source: "chain-scan",
    fulfilled: false, // fulfilled flips true only via /api/redeem or a retried paid call
  };
}

module.exports = { ingestTx, resolveUsdcTransfer };
