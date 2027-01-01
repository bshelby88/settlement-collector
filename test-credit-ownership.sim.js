// Payer-ownership proof before credit redemption + registration-hint attribution guard
// (Q-20261231182411, 2027-01-01).
//
//   1. GET /storefront/credits/:code returns the exact EIP-191 message to sign
//   2. redeem without a signature -> 403, credit untouched
//   3. redeem with a signature from a different address -> 403, credit untouched
//   4. redeem with a signature over a different tx's message -> 403, credit untouched
//   5. redeem with a mismatched payer field -> 403, credit untouched
//   6. redeem with a valid EIP-191 signature from the payer -> 200, credit consumed once
//   7. replay -> 409 (already redeemed); same proof works via X-PAYER-SIGNATURE header
//   8. a registration product_hint on an UNMATCHED order never sets product/product_name;
//      it is recorded as an explicitly unverified hint (product_hint / product_attribution)
//   9. a failing delivery webhook leaves order.product unattributed; a succeeding
//      webhook writes product with product_source="registration-hint"
//  10. a hint for a product outside the order's price candidates is ignored
// Run: node test-credit-ownership.sim.js
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const DATA_DIR = path.join(os.tmpdir(), "storefront-ownership-test-" + process.pid);
fs.rmSync(DATA_DIR, { recursive: true, force: true });
fs.mkdirSync(DATA_DIR, { recursive: true });
process.env.STOREFRONT_DATA_FILE = DATA_DIR; // DIRECTORY; storefront.json is joined inside
process.env.REPORT_CRON_SECRET = "testsecret";

const assert = require("assert");
const express = require("express");
const { privateKeyToAccount } = require("viem/accounts");
const { wireStorefront, claimCode, creditRedeemMessage } = require("./storefront.js");

const payer = privateKeyToAccount("0x" + "11".repeat(32));
const payer2 = privateKeyToAccount("0x" + "22".repeat(32));
const stranger = privateKeyToAccount("0x" + "33".repeat(32));
const PAYER = payer.address.toLowerCase();
const PAYER2 = payer2.address.toLowerCase();

const TX_ONE = "0x" + "1".repeat(64);
const TX_TWO = "0x" + "2".repeat(64);
const TX_UNMATCHED = "0x" + "3".repeat(64);
const TX_WEBHOOK = "0x" + "4".repeat(64);
const TX_WRONG_HINT = "0x" + "5".repeat(64);

const orderBase = (tx, over) => ({
  tx, block: 1000, payer: PAYER, payee: "canonical",
  amount_atomic: "19000000", amount_usd: 19,
  product: null, product_name: null,
  matched: true, ambiguous: false, candidates: [],
  classification: "external", delivered: false, seen_at: 1000000,
  ...over,
});

const orders = [
  orderBase(TX_ONE, { product: "contract-review", product_name: "Contract Review", claim_code: claimCode(TX_ONE) }),
  orderBase(TX_TWO, { payer: PAYER2, product: "contract-review", product_name: "Contract Review", claim_code: claimCode(TX_TWO) }),
  // unmatched transfer: no catalog price match, no candidates (the 2026-12-08 incident shape)
  orderBase(TX_UNMATCHED, { amount_atomic: "12383", amount_usd: 0.012383, matched: false, candidates: [] }),
  // matched ambiguous $19 order delivered over webhook
  orderBase(TX_WEBHOOK, { payer: PAYER2, ambiguous: true, candidates: ["contract-review", "contract-watch"] }),
  // matched ambiguous $19 order registered with a $149 skill-bundle hint
  orderBase(TX_WRONG_HINT, { ambiguous: true, candidates: ["contract-review", "contract-watch"] }),
];

fs.writeFileSync(path.join(DATA_DIR, "storefront.json"), JSON.stringify({ orders, registrations: {} }));

let webhookStatus = 500;
const webhookCalls = [];
const realFetch = global.fetch;
global.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (u.startsWith("http://127.0.0.1")) return realFetch(url, opts);
  if (u.startsWith("https://example.com/cb")) {
    let body = null;
    try { body = JSON.parse(opts.body || "null"); } catch (_) {}
    webhookCalls.push({ status: webhookStatus, type: body && body.type, product: body && body.product, tx: body && body.tx });
    return new Response(JSON.stringify({ ok: webhookStatus < 300 }), { status: webhookStatus, headers: { "content-type": "application/json" } });
  }
  if (u.includes("api.resend.com")) {
    return new Response(JSON.stringify({ id: "mock-resend" }), { status: 200, headers: { "content-type": "application/json" } });
  }
  return new Response("unmocked " + u, { status: 404 });
};

const app = express();
app.use(express.json({ limit: "256kb" }));
const store = wireStorefront(app, { isInternalPayer: () => false, collectorKey: "test-collector-key" });
const srv = app.listen(0);
const base = "http://127.0.0.1:" + srv.address().port;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function postJson(p, body, headers = {}) {
  const r = await realFetch(base + p, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body || {}),
  });
  return { status: r.status, json: await r.json().catch(() => null) };
}
async function getJson(p) {
  const r = await realFetch(base + p);
  return { status: r.status, json: await r.json().catch(() => null) };
}
async function waitFor(fn, ms = 3000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (fn()) return true;
    await sleep(25);
  }
  return Boolean(fn());
}
const sign = (account, tx) => account.signMessage({ message: creditRedeemMessage({ tx }) });

(async () => {
  // 1. GET returns the exact message to sign (and consumes nothing).
  let r = await getJson(`/storefront/credits/${claimCode(TX_ONE)}`);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.ownership_proof.required, true, "GET advertises required ownership proof");
  assert.strictEqual(r.json.ownership_proof.method, "eip191-personal_sign");
  assert.strictEqual(r.json.ownership_proof.message, `RAEN-CREDIT-REDEEM:${TX_ONE}`, "message = RAEN-CREDIT-REDEEM:<tx>");
  assert.strictEqual(r.json.ownership_proof.payer, PAYER);
  const o1 = store.state.orders.find(o => o.tx === TX_ONE);
  assert.strictEqual(o1.credit_redeemed, undefined, "GET does not consume the credit");
  console.log("PASS GET /storefront/credits returns ownership_proof.message and consumes nothing");

  // 2. no signature -> 403, no mutation
  r = await postJson(`/storefront/credits/${claimCode(TX_ONE)}/redeem`, { agent_id: "no-sig" });
  assert.strictEqual(r.status, 403, "missing signature rejected 403");
  assert.strictEqual(r.json.ok, false);
  assert.strictEqual(r.json.ownership_required, true);
  assert.strictEqual(r.json.reason, "missing_signature");
  assert.strictEqual(r.json.message, `RAEN-CREDIT-REDEEM:${TX_ONE}`);
  assert.strictEqual(o1.credit_redeemed, undefined, "missing signature consumes nothing");
  console.log("PASS redeem without signature -> 403 missing_signature, credit untouched");

  // 3. signature from a different address -> 403
  r = await postJson(`/storefront/credits/${claimCode(TX_ONE)}/redeem`, { signature: await sign(stranger, TX_ONE) });
  assert.strictEqual(r.status, 403);
  assert.strictEqual(r.json.reason, "signer_mismatch");
  assert.strictEqual(o1.credit_redeemed, undefined, "wrong signer consumes nothing");
  console.log("PASS redeem signed by a different address -> 403 signer_mismatch, credit untouched");

  // 4. signature over a different tx's message -> 403
  r = await postJson(`/storefront/credits/${claimCode(TX_ONE)}/redeem`, { signature: await sign(payer, TX_TWO) });
  assert.strictEqual(r.status, 403);
  assert.strictEqual(r.json.reason, "signer_mismatch");
  assert.strictEqual(o1.credit_redeemed, undefined, "wrong-message signature consumes nothing");
  console.log("PASS signature over another tx's message -> 403, credit untouched");

  // 5. declared payer mismatch -> 403
  r = await postJson(`/storefront/credits/${claimCode(TX_ONE)}/redeem`, { payer: PAYER2, signature: await sign(payer, TX_ONE) });
  assert.strictEqual(r.status, 403);
  assert.strictEqual(r.json.reason, "payer_mismatch");
  assert.strictEqual(o1.credit_redeemed, undefined, "payer mismatch consumes nothing");
  console.log("PASS declared payer mismatch -> 403 payer_mismatch, credit untouched");

  // 6. valid signature -> 200, consumed once + audited
  const sig1 = await sign(payer, TX_ONE);
  r = await postJson(`/storefront/credits/${claimCode(TX_ONE)}/redeem`, { signature: sig1, agent_id: "owner-agent" });
  assert.strictEqual(r.status, 200, "valid payer signature redeems");
  assert.strictEqual(r.json.ok, true);
  assert.strictEqual(o1.credit_redeemed, true, "credit consumed");
  assert.strictEqual(o1.credit_ownership.method, "eip191-personal_sign");
  assert.strictEqual(o1.credit_ownership.signer, PAYER);
  console.log("PASS valid EIP-191 signature from the payer -> 200 and consumed once");

  // 7. replay -> 409; header path works for a second order
  r = await postJson(`/storefront/credits/${claimCode(TX_ONE)}/redeem`, { signature: sig1, agent_id: "owner-agent" });
  assert.strictEqual(r.status, 409, "replay rejected");
  assert.strictEqual(r.json.error, "credit already redeemed");
  const sig2 = await sign(payer2, TX_TWO);
  r = await postJson(`/storefront/credits/${claimCode(TX_TWO)}/redeem`,
    { agent_id: "header-agent" }, { "X-PAYER-SIGNATURE": sig2, "X-PAYER-ADDRESS": PAYER2 });
  assert.strictEqual(r.status, 200, "X-PAYER-SIGNATURE header path works");
  assert.strictEqual(store.state.orders.find(o => o.tx === TX_TWO).credit_redeemed, true);
  console.log("PASS replay -> 409; X-PAYER-SIGNATURE header path accepted for the second payer");

  // 8. registration product_hint on an UNMATCHED order must never set product/product_name
  webhookStatus = 200;
  r = await postJson("/storefront/register", {
    tx_or_intent: TX_UNMATCHED, callback_url: "https://example.com/cb",
    product: "skill-bundle", agent_id: "hint-tester",
  });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.ok, true);
  await waitFor(() => Boolean(store.state.orders.find(o => o.tx === TX_UNMATCHED).claim_code));
  await sleep(150);
  const oU = store.state.orders.find(o => o.tx === TX_UNMATCHED);
  assert.strictEqual(oU.product, null, "unmatched order product stays null");
  assert.strictEqual(oU.product_name, null, "unmatched order product_name stays null");
  assert.strictEqual(oU.delivered, false, "unmatched order is not delivered");
  assert.strictEqual(oU.product_hint, "skill-bundle", "hint is recorded as an unverified hint");
  assert.strictEqual(oU.product_hint_source, "registration");
  assert.strictEqual(oU.product_attribution, "hint-only-unverified", "clear unverified marker");
  const claimsLookup = await getJson(`/storefront/claims?tx=${TX_UNMATCHED}`);
  const cU = claimsLookup.json.claims[0];
  assert.strictEqual(cU.product, null);
  assert.strictEqual(cU.product_hint, "skill-bundle");
  assert.strictEqual(cU.product_attribution, "hint-only-unverified");
  assert.strictEqual(webhookCalls.filter(c => c.type === "delivery" && c.tx === TX_UNMATCHED).length, 0,
    "no product delivery webhook for an unmatched order");
  console.log("PASS unmatched order + product_hint skill-bundle: product stays null, marked hint-only-unverified");

  // 9. failing delivery webhook must not attribute product; a later success does (marked)
  webhookStatus = 500;
  r = await postJson("/storefront/register", {
    tx_or_intent: TX_WEBHOOK, callback_url: "https://example.com/cb",
    product: "contract-watch", agent_id: "webhook-tester",
  });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.delivery_pending, true);
  await sleep(300);
  const oW = store.state.orders.find(o => o.tx === TX_WEBHOOK);
  assert.strictEqual(oW.delivered, false, "delivery failed on HTTP 500");
  assert.strictEqual(oW.product, null, "failed webhook leaves product unattributed");
  assert.strictEqual(oW.product_name, null, "failed webhook leaves product_name unattributed");
  webhookStatus = 200;
  r = await postJson("/storefront/register", {
    tx_or_intent: TX_WEBHOOK, callback_url: "https://example.com/cb",
    product: "contract-watch", agent_id: "webhook-tester",
  });
  assert.strictEqual(r.status, 200);
  assert(await waitFor(() => oW.delivered === true), "delivery succeeds on HTTP 200");
  assert.strictEqual(oW.product, "contract-watch", "matched order attributed after successful webhook");
  assert.strictEqual(oW.product_name, "Contract Watch (30-day)");
  assert.strictEqual(oW.product_source, "registration-hint", "hint-derived attribution carries the clear marker");
  assert.strictEqual(oW.product_hint, "contract-watch");
  assert(webhookCalls.some(c => c.type === "delivery" && c.tx === TX_WEBHOOK && c.status === 200),
    "delivery webhook actually posted before attribution");
  console.log("PASS failed webhook leaves product null; successful webhook attributes with product_source=registration-hint");

  // 10. a hint outside the order's price candidates is ignored (falls back to catalog default)
  const oH = store.state.orders.find(o => o.tx === TX_WRONG_HINT);
  r = await postJson("/storefront/register", {
    tx_or_intent: TX_WRONG_HINT, callback_url: "https://example.com/cb",
    product: "skill-bundle", agent_id: "wrong-hint-tester",
  });
  assert.strictEqual(r.status, 200);
  assert(await waitFor(() => oH.delivered === true), "matched order delivered via webhook");
  assert.strictEqual(oH.product, "contract-review", "out-of-candidate hint cannot hijack attribution");
  assert.strictEqual(oH.product_source, "amount-match-default");
  console.log("PASS out-of-candidate hint ignored (order keeps the $19 catalog default)");

  await sleep(300);
  srv.close();
  console.log("ALL CREDIT OWNERSHIP SIM CHECKS PASS (10/10)");
  process.exit(0);
})().catch(e => { console.error("SIM FAIL:", e.stack || e.message); process.exit(1); });
