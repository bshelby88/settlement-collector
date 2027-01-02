// Live Base USDC balance of the canonical RAEN treasury, for the /live page.
//
// The /live page's "Treasury (0x9b8a, Base)" stat was a hard-coded string
// ("14.240633 USDC") that went stale as transfers arrived. This module reads
// the real balance with eth_call (USDC.balanceOf) and caches it briefly so the
// page shows the on-chain truth instead of a frozen number.
//
// Read-only: no signing, no state, no writes.
"use strict";

const USDC_BASE = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const BALANCE_OF_SELECTOR = "0x70a08231";
const DEFAULT_TTL_MS = 60 * 1000;

function balanceOfData(address) {
  const hex = String(address || "").toLowerCase().replace(/^0x/, "");
  if (!/^[0-9a-f]{40}$/.test(hex)) throw new Error("invalid address: " + address);
  return BALANCE_OF_SELECTOR + hex.padStart(64, "0");
}

function parseUsdcAtomic(hex) {
  if (typeof hex !== "string" || !/^0x[0-9a-fA-F]+$/.test(hex)) {
    throw new Error("invalid eth_call result");
  }
  const v = BigInt(hex);
  if (v < 0n) throw new Error("negative balance");
  return v;
}

// USDC on Base has 6 decimals.
function atomicToUsd(atomic) {
  return Number(atomic) / 1e6;
}

// rpcFn(method, params) must return the JSON-RPC result (e.g. "0x14c9eda...").
function createTreasuryReader({
  rpcFn,
  address,
  usdc = USDC_BASE,
  ttlMs = DEFAULT_TTL_MS,
  now = () => Date.now(),
}) {
  if (typeof rpcFn !== "function") throw new Error("rpcFn required");
  const data = balanceOfData(address); // validates the address up front
  let cache = null;

  return {
    async read() {
      const t = now();
      if (cache && t - cache.at < ttlMs) {
        return { ...cache.value, cached: true };
      }
      try {
        const hex = await rpcFn("eth_call", [{ to: usdc, data }, "latest"]);
        const atomic = parseUsdcAtomic(hex);
        const value = {
          address,
          network: "eip155:8453",
          asset: usdc,
          usdc_atomic: atomic.toString(),
          usdc: atomicToUsd(atomic),
          checked_at: new Date(t).toISOString(),
          source: "eth_call USDC.balanceOf(treasury) on Base (eip155:8453)",
        };
        cache = { at: t, value };
        return { ...value, cached: false };
      } catch (e) {
        // Keep the last good number on a transient RPC failure, clearly marked.
        if (cache) {
          return { ...cache.value, cached: true, stale: true, error: e.message };
        }
        throw e;
      }
    },
    clear() { cache = null; },
  };
}

module.exports = {
  USDC_BASE,
  BALANCE_OF_SELECTOR,
  DEFAULT_TTL_MS,
  balanceOfData,
  parseUsdcAtomic,
  atomicToUsd,
  createTreasuryReader,
};
