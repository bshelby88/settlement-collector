// Price attribution regression test (Q-20261231182418, 2027-01-01).
// The storefront used a flat ±$0.01 match tolerance, so a 49,000-atom
// ($0.049) payment for raen-tool-worker /api/discovery-fix-pack was attributed
// to contract-eye-pack-10 ($0.05) and minted a 10-call claim.
// Guard:
//   1. discovery-fix-pack exists in CATALOG at $0.049 with no credit_calls
//   2. matchProduct(49000) -> only discovery-fix-pack; matchProduct(50000) ->
//      only contract-eye-pack-10; nearby non-exact sub-dollar amounts -> []
//   3. whole-dollar SKUs keep the ±$0.01 tolerance (boundary checked)
//   4. simulated scan stores the $0.049 order as discovery-fix-pack with no
//      calls_total/calls_remaining (no 10-call pack credit)
//   5. GET /storefront/catalog exposes the SKU; GET /storefront/claims?tx=
//      reports product=discovery-fix-pack, product_name, calls_total null
// Run: node test-price-attribution.sim.js
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const DATA_DIR = path.join(os.tmpdir(), "storefront-price-attribution-test-" + process.pid);
fs.rmSync(DATA_DIR, { recursive: true, force: true });
process.env.STOREFRONT_DATA_FILE = DATA_DIR; // DIRECTORY; storefront.json is joined inside
process.env.REPORT_CRON_SECRET = "testsecret";

const assert = require("assert");
const express = require("express");
const { wireStorefront, CATALOG, matchProduct, claimCode } = require("./storefront.js");

const CANONICAL = "9b8a27e03ceba490953cda8ab1291c0e13baf72f";
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const PAYER = "0x" + "3".repeat(40);
const H0 = 3_000_000;

const pending = [];
const served = new Set();
function addTransfer(tx, block, atomic) {
  pending.push({
    blockNumber: "0x" + block.toString(16),
    transactionHash: tx,
    topics: [TRANSFER_TOPIC, "0x" + PAYER.slice(2).padStart(64, "0"), "0x" + CANONICAL.padStart(64, "0")],
    data: "0x" + BigInt(atomic).toString(16).padStart(64, "0"),
  });
}

const TX_049 = "0x" + "4".repeat(64);
const TX_050 = "0x" + "5".repeat(64);
const TX_0495 = "0x" + "6".repeat(64);
const TX_49 = "0x" + "7".repeat(64);
const TX_149 = "0x" + "8".repeat(64);
addTransfer(TX_049, H0 - 6, 49000);      // $0.049 discovery-fix-pack
addTransfer(TX_050, H0 - 5, 50000);     // $0.050 contract-eye-pack-10
addTransfer(TX_0495, H0 - 4, 49500);    // $0.0495 — near both, exact for neither
addTransfer(TX_49, H0 - 3, 49000000);   // $49 dispute-package
addTransfer(TX_149, H0 - 2, 149005000); // $149.005 — within ±$0.01 of skill-bundle

const realFetch = global.fetch;
global.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (u.startsWith("http://127.0.0.1")) return realFetch(url, opts);
  const rpc = JSON.parse(opts.body);
  const reply = (result) => new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }), { status: 200, headers: { "content-type": "application/json" } });
  if (rpc.method === "eth_blockNumber") return reply("0x" + H0.toString(16));
  if (rpc.method === "eth_getLogs") {
    const from = parseInt(rpc.params[0].fromBlock, 16);
    const to = parseInt(rpc.params[0].toBlock, 16);
    const out = pending.filter(l => !served.has(l.transactionHash) &&
      parseInt(l.blockNumber, 16) >= from && parseInt(l.blockNumber, 16) <= to);
    out.forEach(l => served.add(l.transactionHash));
    return reply(out);
  }
  return new Response("unmocked " + u, { status: 404 });
};

const app = express();
app.use(express.json({ limit: "256kb" }));
const store = wireStorefront(app, { isInternalPayer: () => false, isCrawlerPayer: () => false, collectorKey: "test-collector-key" });
const srv = app.listen(0);
const base = "http://127.0.0.1:" + srv.address().port;
const getJson = async (p) => (await fetch(base + p)).json();

(async () => {
  // 1. Catalog SKU
  assert.strictEqual(CATALOG["discovery-fix-pack"].price_usd, 0.049, "discovery-fix-pack price is $0.049");
  assert.strictEqual(CATALOG["discovery-fix-pack"].credit_calls, undefined, "discovery-fix-pack grants no pack calls");
  assert.strictEqual(CATALOG["contract-eye-pack-10"].price_usd, 0.05, "contract-eye-pack-10 price unchanged");
  assert.strictEqual(CATALOG["contract-eye-pack-10"].credit_calls, 10, "contract-eye-pack-10 still grants 10 calls");
  console.log("PASS catalog has discovery-fix-pack at $0.049 (no credit_calls); contract-eye-pack-10 unchanged");

  // 2. Sub-dollar matching is exact
  assert.deepStrictEqual(matchProduct(49000).map(x => x.id), ["discovery-fix-pack"], "49000 atoms -> discovery-fix-pack only");
  assert.deepStrictEqual(matchProduct(50000).map(x => x.id), ["contract-eye-pack-10"], "50000 atoms -> contract-eye-pack-10 only");
  assert.deepStrictEqual(matchProduct(48999).map(x => x.id), [], "48999 atoms -> no sub-dollar match");
  assert.deepStrictEqual(matchProduct(50001).map(x => x.id), [], "50001 atoms -> no sub-dollar match");
  assert.deepStrictEqual(matchProduct(49500).map(x => x.id), [], "49500 atoms -> no sub-dollar match (never ambiguous)");
  assert.deepStrictEqual(matchProduct(0).map(x => x.id), [], "zero atoms -> no match");
  console.log("PASS matchProduct: 49000 -> discovery-fix-pack only, 50000 -> contract-eye-pack-10 only, 48999/49500/50001 -> []");

  // 3. Whole-dollar tolerance preserved
  assert.deepStrictEqual(matchProduct(49000000).map(x => x.id), ["dispute-package"], "$49 exact -> dispute-package");
  assert.deepStrictEqual(matchProduct(49005000).map(x => x.id), ["dispute-package"], "$49 + $0.005 still matches (within $0.01)");
  assert.deepStrictEqual(matchProduct(49010000).map(x => x.id), ["dispute-package"], "$49 + $0.01 boundary still matches");
  assert.deepStrictEqual(matchProduct(49010001).map(x => x.id), [], "$49 + $0.010001 does not match");
  assert.deepStrictEqual(matchProduct(149005000).map(x => x.id), ["skill-bundle"], "$149.005 still matches skill-bundle");
  console.log("PASS whole-dollar SKUs keep ±$0.01 tolerance (boundary checked)");

  // 4. Simulated scan
  const scan = await getJson("/storefront/scan?secret=testsecret");
  assert.strictEqual(scan.ok, true, "scan ok");

  const o49 = store.state.orders.find(o => o.tx === TX_049);
  assert(o49, "49000-atom order stored");
  assert.strictEqual(o49.matched, true, "49000-atom order matched");
  assert.strictEqual(o49.ambiguous, false, "49000-atom order not ambiguous");
  assert.deepStrictEqual(o49.candidates, ["discovery-fix-pack"], "49000-atom candidates = discovery-fix-pack only");
  assert.strictEqual(o49.product, "discovery-fix-pack", "product = discovery-fix-pack");
  assert.strictEqual(o49.product_name, "x402 Discovery Fix Pack", "product_name = x402 Discovery Fix Pack");
  assert.strictEqual(o49.calls_total, undefined, "no calls_total minted");
  assert.strictEqual(o49.calls_remaining, undefined, "no calls_remaining minted");
  assert.strictEqual(o49.claim_code, claimCode(TX_049), "claim code derived from tx");
  console.log("PASS scan: 49000 atoms -> discovery-fix-pack, no 10-call pack credit");

  const o50 = store.state.orders.find(o => o.tx === TX_050);
  assert.strictEqual(o50.product, "contract-eye-pack-10", "50000-atom order still maps to contract-eye-pack-10");
  assert.strictEqual(o50.calls_total, 10, "50000-atom order still grants 10 calls");
  assert.strictEqual(o50.calls_remaining, 10, "50000-atom order calls_remaining=10");
  console.log("PASS scan: 50000 atoms -> contract-eye-pack-10 with 10 calls");

  const o495 = store.state.orders.find(o => o.tx === TX_0495);
  assert(o495, "49500-atom order stored");
  assert.strictEqual(o495.matched, false, "49500 atoms is unmatched (not misattributed)");
  assert.strictEqual(o495.product, null, "49500 atoms gets no product attribution");
  assert.deepStrictEqual(o495.candidates, [], "49500 atoms has no candidates");

  const o49u = store.state.orders.find(o => o.tx === TX_49);
  assert.strictEqual(o49u.product, "dispute-package", "$49 order -> dispute-package");
  const o149 = store.state.orders.find(o => o.tx === TX_149);
  assert.strictEqual(o149.product, "skill-bundle", "$149.005 order -> skill-bundle via whole-dollar tolerance");
  console.log("PASS scan: 49500 atoms unmatched; $49 and $149.005 match their whole-dollar SKUs");

  // 5. Public endpoints
  const cat = await getJson("/storefront/catalog");
  assert.strictEqual(cat.products["discovery-fix-pack"].price_usd, 0.049, "catalog exposes discovery-fix-pack at 0.049");
  assert.strictEqual(cat.products["discovery-fix-pack"].name, "x402 Discovery Fix Pack");
  assert.strictEqual(cat.products["contract-eye-pack-10"].price_usd, 0.05, "catalog still exposes contract-eye-pack-10 at 0.05");

  const cl = await getJson("/storefront/claims?tx=" + TX_049);
  assert.strictEqual(cl.found, true, "claims lookup finds the 49000-atom order");
  assert.strictEqual(cl.claims.length, 1);
  const c = cl.claims[0];
  assert.strictEqual(c.product, "discovery-fix-pack", "claims?tx= product = discovery-fix-pack");
  assert.strictEqual(c.product_name, "x402 Discovery Fix Pack", "claims?tx= product_name");
  assert.strictEqual(c.matched, true, "claims?tx= matched true");
  assert.strictEqual(c.calls_total, null, "claims?tx= calls_total null (no 10-call pack)");
  assert.strictEqual(c.calls_remaining, null, "claims?tx= calls_remaining null");
  assert.strictEqual(c.multi_use, false, "claims?tx= multi_use false");
  assert.strictEqual(c.claim_code, claimCode(TX_049), "claims?tx= claim code");

  const credits = await getJson("/storefront/credits/" + claimCode(TX_049));
  assert.strictEqual(credits.ok, true);
  assert.strictEqual(credits.product, "discovery-fix-pack");
  assert.strictEqual(credits.multi_use, false, "credit view is not multi-use");
  assert.strictEqual(credits.calls_total, null, "credit view calls_total null");
  console.log("PASS endpoints: catalog + claims?tx= + credits show discovery-fix-pack with no 10-call credit");

  srv.close();
  console.log("ALL PRICE ATTRIBUTION SIM CHECKS PASS (5/5)");
  process.exit(0);
})().catch(e => { console.error("SIM FAIL:", e.stack || e.message); process.exit(1); });
