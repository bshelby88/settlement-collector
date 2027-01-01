// Simulation test for GET /storefront/claims open list (Hermes, 2027-01-01, Q-20261231182403).
// Regression guard: the no-query open-claims list used to include rows a buyer can no
// longer act on (redeemed credits) and non-buyer rows (internal fleet tests, crawler /
// unsolicited-distribution dust), inflating open_claims.
//   1. seeds orders covering every state (open external, internal, stored crawler,
//      crawler reclassified at read time, redeemed single-use, expired pack, open pack,
//      delivered, credit_recorded, unmatched, registered)
//   2. GET /storefront/claims -> only the 2 claimable external rows, each with
//      classification + state
//   3. excluded rows are still reachable via ?tx= with the right state
// Run: node test-claims-open-list.sim.js
process.env.STOREFRONT_DATA_FILE = require("path").join(require("os").tmpdir(), "storefront-claims-test-" + process.pid);
process.env.REPORT_CRON_SECRET = "testsecret";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const express = require("express");
const { wireStorefront } = require("./storefront.js");

const dir = process.env.STOREFRONT_DATA_FILE;
fs.mkdirSync(dir, { recursive: true });

const EXT = "0x" + "b".repeat(40);
const EXT2 = "0x" + "c".repeat(40);
const CRAWLER = "0x4c29ec4f680ca88d0019edbfe3a8ff5c80499494"; // in crawler-wallets.json
const INTERNAL = "0xfbc0eb7811d477e55261d956df39f0046e192240";
const tx = (n) => "0x" + String(n).padStart(64, "0");
const base = (n, over) => ({
  tx: tx(n), block: 1000 + n, payer: EXT, payee: "canonical",
  amount_atomic: "50000", amount_usd: 0.05, product: null, product_name: "Test Product",
  matched: true, ambiguous: false, classification: "external", claim_code: "RAEN-TEST" + n,
  delivered: false, seen_at: 1000000 + n * 1000, ...over,
});

const future = new Date(Date.now() + 7 * 86400000).toISOString();
const past = new Date(Date.now() - 1000).toISOString();
const orders = [
  base(1), // open external -> INCLUDED
  base(2, { payer: INTERNAL, classification: "internal" }), // internal -> excluded
  base(3, { payer: CRAWLER, classification: "external" }), // crawler (read-time) -> excluded
  base(4, { credit_redeemed: true }), // redeemed single-use -> excluded
  base(5, { product: "contract-eye-pack-10", calls_total: 10, calls_remaining: 10, credit_expires_at: past }), // expired pack -> excluded
  base(6, { payer: EXT2, product: "contract-eye-pack-10", calls_total: 10, calls_remaining: 3, credit_expires_at: future }), // open pack -> INCLUDED
  base(7, { delivered: true }), // delivered -> excluded
  base(8, { credit_recorded: true }), // credit recorded -> excluded
  base(9, { matched: false, claim_code: null, amount_atomic: "5000", amount_usd: 0.005 }), // below claim floor, no claim code -> excluded
  base(10, { classification: "crawler", payer: CRAWLER }), // stored crawler -> excluded
  base(11), // registered email -> excluded
];
fs.writeFileSync(path.join(dir, "storefront.json"), JSON.stringify({
  orders,
  registrations: { [tx(11)]: { email: "buyer@example.com", at: Date.now() } },
}));

const app = express();
app.use(express.json({ limit: "256kb" }));
wireStorefront(app, {
  isInternalPayer: (p) => String(p).toLowerCase() === INTERNAL,
  isCrawlerPayer: (p) => String(p).toLowerCase() === CRAWLER,
});
const srv = app.listen(0);
const baseUrl = "http://127.0.0.1:" + srv.address().port;
const get = async (p) => (await fetch(baseUrl + p)).json();

(async () => {
  const d = await get("/storefront/claims");
  assert.strictEqual(d.open_claims, 2, "only the 2 claimable external rows are open");
  assert.deepStrictEqual(d.claims.map(c => c.tx).sort(), [tx(1), tx(6)].sort(), "open rows = tx1 (single) + tx6 (pack)");
  assert(d.claims.every(c => c.classification === "external" && c.state === "open"), "every open row carries classification=external state=open");
  assert(d.claims[0].tx === tx(6) || d.claims[1].tx === tx(6), "pack row present");
  assert.strictEqual(typeof d.open_claims_note, "string", "open_claims_note explains the filter");
  assert.strictEqual(d.claims.some(c => c.tx === tx(2)), false, "internal test payment is not an open claim");
  assert.strictEqual(d.claims.some(c => c.tx === tx(3)), false, "crawler reclassified at read time is not an open claim");
  assert.strictEqual(d.claims.some(c => c.tx === tx(4)), false, "redeemed credit is not an open claim");
  assert.strictEqual(d.claims.some(c => c.tx === tx(5)), false, "expired pack credit is not an open claim");

  // Excluded rows remain reachable by tx lookup, with explicit state.
  const r4 = await get("/storefront/claims?tx=" + tx(4));
  assert.strictEqual(r4.claims.length, 1);
  assert.strictEqual(r4.claims[0].state, "credit_redeemed", "tx lookup reports redeemed state");
  const r2 = await get("/storefront/claims?tx=" + tx(2));
  assert.strictEqual(r2.claims[0].state, "open", "tx lookup still resolves internal row (existing behaviour)");
  const r5 = await get("/storefront/claims?tx=" + tx(5));
  assert.strictEqual(r5.claims[0].state, "credit_expired", "tx lookup reports expired state");

  srv.close();
  console.log("PASS test-claims-open-list: open list = 2 external claimable rows; internal/crawler/redeemed/expired/delivered/registered excluded; tx lookup unchanged");
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
