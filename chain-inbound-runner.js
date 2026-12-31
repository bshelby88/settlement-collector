// chain-inbound-runner.js — wires the Base USDC inbound scan into the collector.
//
// Q-20261231090650 (Audit D 2026-12-31): the ledger was built only from service
// telemetry, so chain payments with no telemetry event were missing (34 transfers
// since the 2026-12-16 register). This scanner pages eth_getLogs (via
// chain-inbound.js), and records any inbound transfer whose tx is not already in
// the event log as a settled event with service "chain-inbound", source
// "chain-scan", so the ledger is chain-complete for the scanned block range.
//
// Cursor (/data/chain-inbound-cursor.json): start_block (fixed first block),
// last_scanned_block (inclusive), last_run, last_error, recorded_total.
"use strict";

const fs = require("fs");
const { scanInbound, blockAtTimestamp, DEFAULT_CHUNK_BLOCKS } = require("./chain-inbound");

const CHAIN_INBOUND_SERVICE = "chain-inbound";
const CHAIN_INBOUND_ROUTE = "(chain inbound; no service telemetry)";

function createChainInboundScanner(opts) {
  const {
    events,
    recordEvent,
    persist,
    rpcFn,
    payee,
    cursorFile = null,
    chunk = DEFAULT_CHUNK_BLOCKS,
    confirmations = 10,
    maxChunksPerRun = 40,
    startBlock = null,
    log = console,
  } = opts || {};
  // `events` may be the live array or a getter (index.js reassigns it when trimming).
  const getEvents = typeof events === "function" ? events : () => events;
  if (!Array.isArray(getEvents())) throw new Error("events array required");
  if (typeof recordEvent !== "function" || typeof persist !== "function") throw new Error("recordEvent/persist required");
  if (typeof rpcFn !== "function") throw new Error("rpcFn required");
  if (!payee) throw new Error("payee required");

  const state = {
    start_block: null,
    last_scanned_block: null,
    updated_at: null,
    last_error: null,
    last_run: null,
    recorded_total: 0,
  };
  if (cursorFile) {
    try {
      if (fs.existsSync(cursorFile)) {
        const saved = JSON.parse(fs.readFileSync(cursorFile, "utf8"));
        if (saved && typeof saved === "object") {
          for (const k of Object.keys(state)) {
            if (saved[k] !== undefined) state[k] = saved[k];
          }
        }
      }
    } catch (e) {
      log.warn(`[chain-inbound] cursor load failed: ${e.message}`);
    }
  }

  let running = false;

  function save() {
    if (!cursorFile) return;
    try {
      fs.mkdirSync(require("path").dirname(cursorFile), { recursive: true });
      fs.writeFileSync(cursorFile, JSON.stringify(state, null, 2));
    } catch (e) {
      log.warn(`[chain-inbound] cursor save failed: ${e.message}`);
    }
  }

  function knownTxSet() {
    const set = new Set();
    for (const e of getEvents()) if (e && e.tx) set.add(String(e.tx).toLowerCase());
    return set;
  }

  async function initialStartBlock(head) {
    if (Number.isInteger(startBlock) && startBlock >= 0) return startBlock;
    let minTs = null;
    for (const e of getEvents()) {
      if (e && Number.isFinite(e.ts) && (minTs == null || e.ts < minTs)) minTs = e.ts;
    }
    if (minTs == null) return Math.max(0, head - chunk * 20);
    try {
      return await blockAtTimestamp(
        (ref) => rpcFn("eth_getBlockByNumber", [typeof ref === "number" ? "0x" + ref.toString(16) : ref, false]),
        minTs,
      );
    } catch (e) {
      log.warn(`[chain-inbound] blockAtTimestamp failed (${e.message}); falling back to ${chunk} blocks back`);
      return Math.max(0, head - chunk);
    }
  }

  // Scan from the cursor (or an explicit fromBlock) up to head - confirmations,
  // at most `maxChunks` chunks per run. Returns a summary object.
  async function run(runOpts = {}) {
    if (running) return { ok: false, error: "chain inbound scan already running" };
    running = true;
    try {
      const head = Number(BigInt(await rpcFn("eth_blockNumber", [])));
      const to = Number.isInteger(runOpts.toBlock) ? runOpts.toBlock : Math.max(0, head - confirmations);
      let from;
      if (Number.isInteger(runOpts.fromBlock)) {
        from = runOpts.fromBlock;
        if (state.start_block == null || from < state.start_block) state.start_block = from;
      } else if (state.last_scanned_block != null) {
        from = Number(state.last_scanned_block) + 1;
      } else {
        from = await initialStartBlock(head);
        state.start_block = from;
      }
      if (from > to) {
        state.last_error = null;
        state.updated_at = Date.now();
        state.last_run = { at: Date.now(), from_block: from, to_block: to, head, inbound: 0, recorded: 0, note: "up to date" };
        save();
        return { ok: true, up_to_date: true, from_block: from, to_block: to, head, inbound: 0, recorded: 0, added: [] };
      }
      const chunks = Math.max(1, Number.isInteger(runOpts.maxChunks) ? runOpts.maxChunks : maxChunksPerRun);
      const end = Math.min(to, from + chunks * chunk - 1);
      const { rows } = await scanInbound({ rpcFn, fromBlock: from, toBlock: end, payee, chunk });
      const known = knownTxSet();
      const blockTs = new Map();
      const added = [];
      for (const row of rows) {
        if (known.has(row.tx)) continue;
        let tsMs = Number.isFinite(row.ts) ? row.ts : null;
        if (tsMs == null && row.block != null) {
          // eth_getLogs does not carry block timestamps; resolve once per block.
          if (!blockTs.has(row.block)) {
            let t = null;
            try {
              const b = await rpcFn("eth_getBlockByNumber", ["0x" + Number(row.block).toString(16), false]);
              if (b && b.timestamp != null) t = Number(BigInt(b.timestamp)) * 1000;
            } catch (e) { /* keep null; event falls back to now */ }
            blockTs.set(row.block, t);
          }
          tsMs = blockTs.get(row.block);
        }
        const ev = {
          service: CHAIN_INBOUND_SERVICE,
          event: "settled",
          route: CHAIN_INBOUND_ROUTE,
          price_usd: row.amount_usd,
          status: 200,
          error_class: "",
          latency_ms: 0,
          tx: row.tx,
          payer: row.payer,
          amount_atomic: row.amount_atomic,
          amount_source: "chain-verified-receipt",
          source: "chain-scan",
          block: row.block,
          ts: Number.isFinite(tsMs) ? tsMs : Date.now(),
        };
        recordEvent(ev);
        persist(ev);
        known.add(row.tx);
        added.push({ tx: row.tx, block: row.block, payer: row.payer, amount_usd: row.amount_usd });
      }
      state.last_scanned_block = end;
      state.updated_at = Date.now();
      state.last_error = null;
      state.recorded_total = (state.recorded_total || 0) + added.length;
      state.last_run = { at: Date.now(), from_block: from, to_block: end, head, inbound: rows.length, recorded: added.length };
      save();
      log.log(`[chain-inbound] scanned blocks ${from}..${end} (head ${head}): ${rows.length} inbound tx, ${added.length} recorded`);
      return { ok: true, from_block: from, to_block: end, head, inbound: rows.length, recorded: added.length, added };
    } catch (e) {
      state.last_error = String((e && e.message) || e).slice(0, 300);
      state.last_run = { at: Date.now(), error: state.last_error };
      save();
      log.warn(`[chain-inbound] scan failed: ${state.last_error}`);
      return { ok: false, error: state.last_error };
    } finally {
      running = false;
    }
  }

  return { state, run, isRunning: () => running };
}

module.exports = { createChainInboundScanner, CHAIN_INBOUND_SERVICE, CHAIN_INBOUND_ROUTE };
