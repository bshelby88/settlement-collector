// /treasury.json + live /live treasury ticker sim test.
// Read-only: spawns settlement-collector against a local mock JSON-RPC server.
// No network, no secrets.
// Run: node test-treasury-balance.sim.js
"use strict";

const assert = require("assert");
const http = require("http");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const {
  USDC_BASE,
  BALANCE_OF_SELECTOR,
  balanceOfData,
  parseUsdcAtomic,
  atomicToUsd,
  createTreasuryReader,
} = require("./treasury-balance");

const CANON = "0x9b8a27e03ceba490953cda8ab1291c0e13baf72f";
const ATOMIC = 21793562n; // 21.793562 USDC
const EXPECTED = 21.793562;
const HAPPY_HEX = "0x" + ATOMIC.toString(16).padStart(64, "0");

(async () => {
  // --- unit: calldata encoding ---
  assert.strictEqual(BALANCE_OF_SELECTOR, "0x70a08231");
  assert.strictEqual(
    balanceOfData(CANON),
    "0x70a08231" + CANON.slice(2).padStart(64, "0"),
    "eth_call data = selector + left-padded lowercase address"
  );
  assert.strictEqual(
    balanceOfData("0x9B8A27E03CEBA490953CDA8AB1291C0E13BAF72F"),
    balanceOfData(CANON),
    "uppercase checksummed address normalized"
  );
  assert.throws(() => balanceOfData("0x1234"), /invalid address/);
  assert.throws(() => balanceOfData("not-an-address"), /invalid address/);
  console.log("PASS balanceOfData encodes USDC.balanceOf and rejects junk addresses");

  // --- unit: result decoding ---
  assert.strictEqual(parseUsdcAtomic(HAPPY_HEX), ATOMIC);
  assert.strictEqual(parseUsdcAtomic("0x0"), 0n);
  assert.strictEqual(atomicToUsd(ATOMIC), EXPECTED);
  assert.throws(() => parseUsdcAtomic("0x"));
  assert.throws(() => parseUsdcAtomic("not-hex"));
  assert.throws(() => parseUsdcAtomic(null));
  console.log("PASS parseUsdcAtomic decodes 6-decimal USDC and rejects junk");

  // --- unit: reader caching, TTL expiry, stale-on-error, throw without cache ---
  {
    let t = 1_000_000;
    const calls = [];
    let mode = "ok";
    const reader = createTreasuryReader({
      rpcFn: async (method, params) => {
        calls.push({ method, params });
        if (mode === "fail") throw new Error("rpc eth_call http 503");
        return HAPPY_HEX;
      },
      address: CANON,
      ttlMs: 60_000,
      now: () => t,
    });
    let r = await reader.read();
    assert.strictEqual(r.usdc, EXPECTED);
    assert.strictEqual(r.cached, false);
    assert.strictEqual(r.address, CANON);
    assert.strictEqual(r.network, "eip155:8453");
    assert.strictEqual(r.asset, USDC_BASE);
    assert.strictEqual(r.usdc_atomic, ATOMIC.toString());
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].method, "eth_call");
    assert.deepStrictEqual(calls[0].params, [
      { to: USDC_BASE, data: balanceOfData(CANON) },
      "latest",
    ]);

    // cache hit inside TTL: no second RPC
    t += 30_000;
    r = await reader.read();
    assert.strictEqual(r.usdc, EXPECTED);
    assert.strictEqual(r.cached, true);
    assert.strictEqual(calls.length, 1, "cached read must not call RPC");

    // after TTL: fresh RPC
    t += 60_000;
    r = await reader.read();
    assert.strictEqual(r.cached, false);
    assert.strictEqual(calls.length, 2);

    // RPC failure after a good read: serve last good value marked stale
    t += 60_000;
    mode = "fail";
    r = await reader.read();
    assert.strictEqual(r.usdc, EXPECTED, "stale read keeps last good balance");
    assert.strictEqual(r.cached, true);
    assert.strictEqual(r.stale, true);
    assert.ok(/rpc eth_call http 503/.test(r.error));
    console.log("PASS reader caches 60s, refreshes after TTL, serves stale-on-error");

    // failure with no cache: throws (route maps it to 502)
    reader.clear();
    await assert.rejects(() => reader.read(), /rpc eth_call http 503/);
    console.log("PASS reader throws when RPC fails and no cached value exists");
  }

  // --- live route: spawn index.js against a local mock RPC ---
  const rpcCalls = [];
  let rpcMode = "ok";
  const rpcServer = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const msg = JSON.parse(body || "{}");
      rpcCalls.push(msg);
      res.setHeader("content-type", "application/json");
      if (rpcMode === "fail") {
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "mock rpc down" } }));
        return;
      }
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: HAPPY_HEX }));
    });
  });
  await new Promise((r) => rpcServer.listen(0, "127.0.0.1", r));
  const rpcUrl = "http://127.0.0.1:" + rpcServer.address().port;

  const PORT = 4678;
  const base = "http://127.0.0.1:" + PORT;
  const dataDir = path.join(os.tmpdir(), "treasury-test-" + process.pid);
  require("fs").rmSync(dataDir, { recursive: true, force: true });
  require("fs").mkdirSync(dataDir, { recursive: true });

  const server = spawn("node", ["index.js"], {
    env: {
      ...process.env,
      PORT: String(PORT),
      BASE_RPC: rpcUrl,
      TREASURY_CACHE_MS: "1500",
      STOREFRONT_DATA_FILE: dataDir,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let serverLog = "";
  server.stdout.on("data", (d) => (serverLog += d));
  server.stderr.on("data", (d) => (serverLog += d));

  const kill = () => { try { server.kill(); } catch (_) {} rpcServer.close(); };
  try {
    let up = false;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 250));
      try { await fetch(base + "/health"); up = true; break; } catch (_) {}
    }
    if (!up) {
      console.log("SERVER FAILED TO BOOT\n" + serverLog.slice(-800));
      kill();
      process.exit(1);
    }

    // 1. GET /treasury.json returns the live on-chain balance
    let r = await fetch(base + "/treasury.json");
    let j = await r.json();
    assert.strictEqual(r.status, 200);
    assert.strictEqual(j.address, CANON);
    assert.strictEqual(j.network, "eip155:8453");
    assert.strictEqual(j.asset, USDC_BASE);
    assert.strictEqual(j.usdc, EXPECTED);
    assert.strictEqual(j.usdc_atomic, ATOMIC.toString());
    assert.strictEqual(j.cached, false);
    assert.ok(!Number.isNaN(Date.parse(j.checked_at)), "checked_at is ISO time");
    assert.ok(/balanceOf/.test(j.source));
    assert.strictEqual(rpcCalls.length, 1, "one eth_call on first read");
    assert.strictEqual(rpcCalls[0].method, "eth_call");
    assert.strictEqual(rpcCalls[0].params[0].to, USDC_BASE);
    assert.strictEqual(rpcCalls[0].params[0].data, balanceOfData(CANON));
    console.log("PASS GET /treasury.json returns the eth_call balance and metadata");

    // 2. second read is served from cache (no extra RPC)
    r = await fetch(base + "/treasury.json");
    j = await r.json();
    assert.strictEqual(r.status, 200);
    assert.strictEqual(j.cached, true);
    assert.strictEqual(j.usdc, EXPECTED);
    assert.strictEqual(rpcCalls.length, 1, "cached second read makes no RPC call");
    console.log("PASS GET /treasury.json caches the RPC read (60s)");

    // 3. /live no longer hard-codes the stale number and wires the ticker to /treasury.json
    r = await fetch(base + "/live");
    const html = await r.text();
    assert.strictEqual(r.status, 200);
    assert.ok(html.includes('id="c-treasury"'));
    assert.ok(!html.includes("14.240633"), "hard-coded treasury number removed");
    assert.ok(html.includes('loadTreasury'), "live page loads the treasury ticker");
    assert.ok(html.includes('jget("/treasury.json")'), "ticker reads /treasury.json");
    assert.ok(html.includes('id="c-treasury">— USDC<'), "static fallback is a dash, not a frozen balance");
    console.log("PASS /live uses /treasury.json and no longer hard-codes the treasury balance");

    // 4. RPC failure after TTL: keep the last good value, marked stale
    await new Promise((resolve) => setTimeout(resolve, 1700));
    rpcMode = "fail";
    r = await fetch(base + "/treasury.json");
    j = await r.json();
    assert.strictEqual(r.status, 200, "stale cache still answers 200 when the RPC errors");
    assert.strictEqual(j.cached, true);
    assert.strictEqual(j.stale, true);
    assert.strictEqual(j.usdc, EXPECTED, "stale read keeps the last good balance");
    assert.ok(/mock rpc down/.test(j.error || ""), "stale read carries the RPC error text");
    assert.strictEqual(rpcCalls.length, 2, "one fresh RPC attempt was made");
    console.log("PASS /treasury.json serves the last good value (stale) when the RPC errors");

    // 5. fresh server, RPC unreachable and no cache: 502 JSON, never a crash
    kill();
    await new Promise((resolve) => setTimeout(resolve, 200));
    const PORT2 = 4679;
    const base2 = "http://127.0.0.1:" + PORT2;
    const server2 = spawn("node", ["index.js"], {
      env: {
        ...process.env,
        PORT: String(PORT2),
        BASE_RPC: rpcUrl, // rpcServer is closed -> connection refused
        TREASURY_CACHE_MS: "60000",
        STOREFRONT_DATA_FILE: dataDir,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let log2 = "";
    server2.stdout.on("data", (d) => (log2 += d));
    server2.stderr.on("data", (d) => (log2 += d));
    try {
      let up2 = false;
      for (let i = 0; i < 40; i++) {
        await new Promise((r2) => setTimeout(r2, 250));
        try { await fetch(base2 + "/health"); up2 = true; break; } catch (_) {}
      }
      if (!up2) throw new Error("second server failed to boot: " + log2.slice(-400));
      r = await fetch(base2 + "/treasury.json");
      j = await r.json();
      assert.strictEqual(r.status, 502, "no cache + dead RPC -> 502");
      assert.strictEqual(j.error, "treasury balance unavailable");
      assert.strictEqual(j.address, CANON);
      assert.strictEqual(j.network, "eip155:8453");
      assert.ok(j.detail && j.detail.length > 0, "502 carries the RPC failure detail");
      console.log("PASS /treasury.json returns 502 JSON when the RPC is unreachable and nothing is cached");
    } finally {
      try { server2.kill(); } catch (_) {}
    }

    console.log("ALL TREASURY PIPELINE CHECKS PASS");
    setTimeout(() => process.exit(0), 200);
  } catch (e) {
    console.error("SIM FAIL:", e.stack || e.message);
    kill();
    process.exit(1);
  }
})().catch((e) => {
  console.error("SIM FAIL:", e.stack || e.message);
  process.exit(1);
});
