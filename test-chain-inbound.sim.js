// Chain-inbound backfill sim test (Q-20261231090650 / Audit D 2026-12-31).
// The ledger is telemetry-first; a Base USDC payment to the treasury from a
// service that emits no telemetry event was invisible. The scanner pages
// eth_getLogs (50k-block chunks) for USDC Transfer logs to the payee and
// records unseen txs as settled events (service "chain-inbound"). No network.
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { USDC_ADDRESS, TRANSFER_TOPIC } = require("./usdc-amount");
const { DEFAULT_CHUNK_BLOCKS, topicForAddress, aggregateInbound, scanInbound, chainCoverage } = require("./chain-inbound");
const { createChainInboundScanner, CHAIN_INBOUND_SERVICE } = require("./chain-inbound-runner");

const PAYEE = "0x9b8a27e03ceba490953cda8ab1291c0e13baf72f";
const PAYER = "0x4b5c71082d027d16d2a146465d66f9eec11634f6";
const PAYER2 = "0xfbc0eb7811d477e55261d956df39f0046e192240";
const TX = (n) => "0x" + String(n).padStart(64, "a");
const TXB = (n) => "0x" + String(n).padStart(64, "b");

function log({ from, to, atoms, tx, block, logIndex = 0 }) {
  return {
    address: USDC_ADDRESS,
    topics: [TRANSFER_TOPIC, topicForAddress(from), topicForAddress(to)],
    data: "0x" + BigInt(atoms).toString(16).padStart(64, "0"),
    transactionHash: tx,
    blockNumber: "0x" + Number(block).toString(16),
    logIndex: "0x" + Number(logIndex).toString(16),
  };
}

// 1. topicForAddress pads a 20-byte address into a 32-byte topic; rejects garbage
{
  assert.strictEqual(topicForAddress(PAYEE), "0x" + "0".repeat(24) + PAYEE.slice(2));
  assert.strictEqual(topicForAddress(PAYEE.toUpperCase().replace("0X", "0x")), "0x" + "0".repeat(24) + PAYEE.slice(2));
  assert.throws(() => topicForAddress("0x1234"));
  assert.throws(() => topicForAddress(""));
}

// 2. aggregateInbound sums multiple Transfer logs in the same tx and drops other payees
{
  const logs = [
    log({ from: PAYER, to: PAYEE, atoms: 5000, tx: TX(1), block: 10 }),
    log({ from: PAYER, to: PAYEE, atoms: 2500, tx: TX(1), block: 10, logIndex: 1 }), // same tx, second transfer
    log({ from: PAYER2, to: PAYEE, atoms: 1000, tx: TX(2), block: 5 }),
    log({ from: PAYER, to: PAYER2, atoms: 999999, tx: TX(3), block: 7 }),             // not our payee
    log({ from: PAYER, to: PAYEE, atoms: 0, tx: TX(4), block: 8 }),                   // zero amount ignored
  ];
  const rows = aggregateInbound(logs, { payee: PAYEE });
  assert.strictEqual(rows.length, 2);
  assert.strictEqual(rows[0].tx, TX(2), "sorted by block ascending");
  assert.strictEqual(rows[0].amount_usd, 0.001);
  assert.strictEqual(rows[1].tx, TX(1));
  assert.strictEqual(rows[1].amount_atomic, "7500");
  assert.strictEqual(rows[1].amount_usd, 0.0075);
  assert.strictEqual(rows[1].payer, PAYER);
}

async function main() {
// 3. scanInbound chunks the range and issues one eth_getLogs per chunk with the payee topic
{
  const calls = [];
  const rpcFn = async (method, params) => {
    calls.push({ method, params });
    const from = Number(BigInt(params[0].fromBlock));
    const to = Number(BigInt(params[0].toBlock));
    if (from <= 3 && to >= 3) return [log({ from: PAYER, to: PAYEE, atoms: 10000, tx: TX(9), block: 3 })];
    return [];
  };
  const out = await scanInbound({ rpcFn, fromBlock: 1, toBlock: 6, payee: PAYEE, chunk: 2 });
  assert.strictEqual(out.chunks, 3, "1..6 with chunk 2 = 3 RPC calls");
  assert.strictEqual(calls.length, 3);
  assert.strictEqual(calls[0].method, "eth_getLogs");
  assert.strictEqual(calls[0].params[0].address, USDC_ADDRESS);
  assert.deepStrictEqual(calls[0].params[0].topics, [TRANSFER_TOPIC, null, topicForAddress(PAYEE)]);
  assert.strictEqual(calls[0].params[0].fromBlock, "0x1");
  assert.strictEqual(calls[0].params[0].toBlock, "0x2");
  assert.strictEqual(out.rows.length, 1);
  assert.strictEqual(out.rows[0].amount_usd, 0.01);
  const empty = await scanInbound({ rpcFn, fromBlock: 5, toBlock: 4, payee: PAYEE, chunk: 2 });
  assert.deepStrictEqual(empty, { rows: [], chunks: 0 });
}

// 4. Runner: records only unseen txs, persists them, advances the cursor, survives restart
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chain-inbound-"));
  const cursorFile = path.join(dir, "cursor.json");
  const events = [
    { service: "demo", event: "settled", tx: TX(1), payer: PAYER, price_usd: 0.01, ts: 1000 },
  ];
  const persisted = [];
  const head = 100;
  const inbound = [
    log({ from: PAYER, to: PAYEE, atoms: 12000, tx: TX(1), block: 51 }),  // already known
    log({ from: PAYER, to: PAYEE, atoms: 30000, tx: TX(2), block: 60 }),  // new
    log({ from: PAYER2, to: PAYEE, atoms: 5000, tx: TX(3), block: 80 }),  // new, internal wallet
  ];
  const rpcFn = async (method, params) => {
    if (method === "eth_blockNumber") return "0x" + head.toString(16);
    if (method === "eth_getLogs") {
      const from = Number(BigInt(params[0].fromBlock));
      const to = Number(BigInt(params[0].toBlock));
      return inbound.filter((l) => {
        const b = Number(BigInt(l.blockNumber));
        return b >= from && b <= to;
      });
    }
    if (method === "eth_getBlockByNumber") {
      const n = Number(BigInt(params[0]));
      return { number: params[0], timestamp: "0x" + (1700000000 + n).toString(16) };
    }
    throw new Error("unexpected rpc " + method);
  };
  const scanner = createChainInboundScanner({
    events: () => events,
    recordEvent: (ev) => events.push(ev),
    persist: (ev) => persisted.push(ev),
    rpcFn,
    payee: PAYEE,
    cursorFile,
    chunk: 50,
    confirmations: 10,
    maxChunksPerRun: 10,
    startBlock: 1,
    log: { log() {}, warn() {} },
  });
  const r1 = await scanner.run();
  assert.strictEqual(r1.ok, true);
  assert.strictEqual(r1.from_block, 1);
  assert.strictEqual(r1.to_block, 90, "head 100 - confirmations 10");
  assert.strictEqual(r1.inbound, 3);
  assert.strictEqual(r1.recorded, 2, "TX(1) already in events is skipped");
  assert.strictEqual(persisted.length, 2);
  const ev2 = persisted.find((e) => e.tx === TX(2));
  assert.strictEqual(ev2.service, CHAIN_INBOUND_SERVICE);
  assert.strictEqual(ev2.event, "settled");
  assert.strictEqual(ev2.price_usd, 0.03);
  assert.strictEqual(ev2.payer, PAYER);
  assert.strictEqual(ev2.amount_source, "chain-verified-receipt");
  assert.strictEqual(ev2.source, "chain-scan");
  assert.strictEqual(ev2.ts, (1700000000 + 60) * 1000, "block timestamp resolved when log has none");
  assert.ok(fs.existsSync(cursorFile));
  const saved = JSON.parse(fs.readFileSync(cursorFile, "utf8"));
  assert.strictEqual(saved.last_scanned_block, 90);
  assert.strictEqual(saved.start_block, 1);
  assert.strictEqual(saved.recorded_total, 2);

  // Second run: fromBlock = 91 > toBlock 90 -> up to date, nothing recorded
  const r2 = await scanner.run();
  assert.strictEqual(r2.ok, true);
  assert.strictEqual(r2.up_to_date, true);
  assert.strictEqual(r2.recorded, 0);
  assert.strictEqual(persisted.length, 2);

  // Restart: a new scanner instance resumes from cursorFile, not startBlock
  const persisted2 = [];
  const scanner2 = createChainInboundScanner({
    events: () => events,
    recordEvent: (ev) => events.push(ev),
    persist: (ev) => persisted2.push(ev),
    rpcFn,
    payee: PAYEE,
    cursorFile,
    chunk: 50,
    confirmations: 10,
    startBlock: 1,
    log: { log() {}, warn() {} },
  });
  assert.strictEqual(scanner2.state.last_scanned_block, 90);

  // RPC failure: recorded in state, cursor unchanged, no throw
  const bad = createChainInboundScanner({
    events: () => events,
    recordEvent: (ev) => events.push(ev),
    persist: (ev) => persisted2.push(ev),
    rpcFn: async () => { throw new Error("rpc down"); },
    payee: PAYEE,
    cursorFile: path.join(dir, "cursor-bad.json"),
    startBlock: 1,
    log: { log() {}, warn() {} },
  });
  const r3 = await bad.run();
  assert.strictEqual(r3.ok, false);
  assert.match(bad.state.last_error, /rpc down/);
  assert.strictEqual(bad.state.last_scanned_block, null);
  assert.strictEqual(persisted2.length, 0);

  // chainCoverage (Q-20261216182925): /ledger.json must state the block from which the
  // ledger is chain-complete and that totals are a floor before it.
  {
    const none = chainCoverage(null);
    assert.strictEqual(none.complete_from_block, null);
    assert.strictEqual(none.last_scanned_block, null);
    assert.match(none.note, /FLOOR/);
    const cov = chainCoverage({ start_block: 71382246, last_scanned_block: 77781201, updated_at: 123, recorded_total: 34, last_error: null });
    assert.strictEqual(cov.complete_from_block, 71382246);
    assert.strictEqual(cov.last_scanned_block, 77781201);
    assert.strictEqual(cov.recorded_total, 34);
    assert.match(cov.note, /chain-complete for Base blocks >= 71382246/);
    assert.match(cov.note, /FLOOR for blocks before 71382246/);
    const bad2 = chainCoverage({ start_block: "x", last_scanned_block: undefined });
    assert.strictEqual(bad2.complete_from_block, null);
    assert.strictEqual(bad2.note.indexOf("FLOOR") > -1, true);
  }

  console.log("chain-inbound sim: ALL PASS (topic padding, per-tx aggregation, chunked eth_getLogs, dedupe, cursor persistence, error path, chainCoverage floor label) [chunk default " + DEFAULT_CHUNK_BLOCKS + "]");
}
}

main().catch((e) => { console.error(e); process.exit(1); });
