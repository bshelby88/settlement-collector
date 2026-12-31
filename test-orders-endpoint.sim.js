
// Simulation test for GET /storefront/orders ordering (Hermes, 2026-12-31).
// Regression guard: with more than 200 orders the endpoint used to return the OLDEST
// 200 (`.slice(-200)` on a newest-first array) and hid every newer order.
//   1. seeds 250 orders (oldest first, as addOrder() pushes them)
//   2. GET /storefront/orders -> newest-first, default limit 200, includes the newest
//   3. ?limit=5 -> the 5 newest
//   4. ?limit=500 -> all 250 (cap 5000)
//   5. ?limit=abc -> falls back to 200; ?limit=99999 -> clamped to 5000
// Run: node test-orders-endpoint.sim.js
process.env.STOREFRONT_DATA_FILE = require("path").join(require("os").tmpdir(), "storefront-orders-test-" + process.pid);
process.env.REPORT_CRON_SECRET = "testsecret";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const express = require("express");
const { wireStorefront } = require("./storefront.js");

const dir = process.env.STOREFRONT_DATA_FILE;
fs.mkdirSync(dir, { recursive: true });
const N = 250;
const CRAWLER = "0x4c29ec4f680ca88d0019edbfe3a8ff5c80499494"; // in crawler-wallets.json
const orders = [];
for (let i = 0; i < N; i++) {
  orders.push({
    tx: "0x" + String(i).padStart(64, "0"),
    block: 1000 + i,
    // the last 10 orders were stored as "external" but come from a payer that was
    // added to crawler-wallets.json afterwards -> the endpoint must report "crawler"
    payer: i >= N - 10 ? CRAWLER : "0x" + "a".repeat(40),
    payee: "canonical",
    amount_atomic: "5000",
    amount_usd: 0.005,
    product: null,
    matched: false,
    classification: "external",
    seen_at: 1000000 + i * 1000, // ascending: last pushed = newest
  });
}
fs.writeFileSync(path.join(dir, "storefront.json"), JSON.stringify({ orders }));

const app = express();
app.use(express.json({ limit: "256kb" }));
wireStorefront(app, { isInternalPayer: () => false, isCrawlerPayer: (p) => String(p).toLowerCase() === CRAWLER });
const srv = app.listen(0);
const base = "http://127.0.0.1:" + srv.address().port;
const get = async (p) => (await fetch(base + p)).json();

(async () => {
  const d = await get("/storefront/orders");
  assert.strictEqual(d.total_orders, N, "total_orders = 250");
  assert.strictEqual(d.limit, 200, "default limit 200");
  assert.strictEqual(d.orders.length, 200, "default returns 200 rows");
  assert.strictEqual(d.orders[0].tx, orders[N - 1].tx, "first row is the NEWEST order (regression: was the oldest)");
  assert.strictEqual(d.orders[199].tx, orders[N - 200].tx, "last row of default page is the 200th newest");
  assert(d.orders.every((o, i) => i === 0 || o.seen_at < d.orders[i - 1].seen_at), "strictly newest-first");

  const five = await get("/storefront/orders?limit=5");
  assert.strictEqual(five.orders.length, 5, "limit=5 returns 5");
  assert.deepStrictEqual(five.orders.map(o => o.tx), orders.slice(-5).reverse().map(o => o.tx), "limit=5 = 5 newest, newest first");

  const all = await get("/storefront/orders?limit=500");
  assert.strictEqual(all.orders.length, N, "limit=500 returns all 250");
  assert.strictEqual(all.orders[N - 1].tx, orders[0].tx, "oldest order still reachable with a higher limit");

  const bad = await get("/storefront/orders?limit=abc");
  assert.strictEqual(bad.limit, 200, "non-numeric limit falls back to 200");

  const clamp = await get("/storefront/orders?limit=99999");
  assert.strictEqual(clamp.limit, 5000, "limit clamps to 5000");

  // read-time reclassification: stored "external" + payer now on the crawler list -> "crawler"
  const rc = d.orders.filter(o => o.classification === "crawler");
  assert.strictEqual(rc.length, 10, "10 orders from the crawler payer reported as crawler");
  assert(rc.every(o => o.classification_stored === "external"), "stored class is preserved in classification_stored");
  assert.strictEqual(d.counts_by_classification.crawler, 10, "counts_by_classification.crawler = 10");
  assert.strictEqual(d.counts_by_classification.external, 190, "counts_by_classification.external = 190");
  assert.strictEqual(d.orders.filter(o => o.classification === "external" && o.payer === CRAWLER).length, 0, "no crawler payer left labelled external");

  srv.close();
  console.log("ALL STOREFRONT ORDERS ENDPOINT CHECKS PASS (5/5)");
  process.exit(0);
})().catch(e => { console.error("SIM FAIL:", e.message); process.exit(1); });
