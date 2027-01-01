// Storefront email-abuse guards simulation (Q-20270101005357).
// Mocks Resend; drives the real storefront module + wireStorefront Express app:
//   1. disposable domains are detected (isDisposableEmail) and never armed
//   2. POST /storefront/register with an unpaid intent arms the sequence but sends NO email
//   3. once a paid order exists for that tx, the next checkOnboarding pass sends T0 exactly once
//   4. POST /storefront/register is rate limited per IP (5 / 10 min -> 429 + Retry-After),
//      and a different IP is unaffected
//   5. POST /connector/signup rejects undeliverable/disposable addresses (400)
//      and is rate limited per IP (5 / 10 min -> 429), one email per accepted signup
// Run: node test-storefront-email-abuse.sim.js
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const DATA_DIR = path.join(os.tmpdir(), "storefront-abuse-test-" + process.pid);
fs.rmSync(DATA_DIR, { recursive: true, force: true });
fs.mkdirSync(DATA_DIR, { recursive: true });
process.env.STOREFRONT_DATA_FILE = DATA_DIR;
process.env.REPORT_CRON_SECRET = "testsecret";
process.env.RESEND_API_KEY = "test-key";

const assert = require("assert");
const express = require("express");
const { wireStorefront, isDisposableEmail, isDeliverableEmail, isPaidBacked } = require("./storefront.js");

let resendCalls = [];
const realFetch = global.fetch;
global.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (u.startsWith("http://127.0.0.1")) return realFetch(url, opts);
  if (u.includes("api.resend.com")) {
    const body = JSON.parse(opts.body);
    resendCalls.push({ to: body.to, subject: body.subject });
    return new Response(JSON.stringify({ id: "mock-" + resendCalls.length }), { status: 200, headers: { "content-type": "application/json" } });
  }
  return new Response("unmocked " + u, { status: 404 });
};
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

(async () => {
  // 1. disposable predicate
  for (const bad of ["x@mailinator.com", "x@sub.mailinator.com", "x@yopmail.fr", "x@10minutemail.com", "x@tempmail.com"]) {
    assert.strictEqual(isDisposableEmail(bad), true, "disposable: " + bad);
    assert.strictEqual(isDeliverableEmail(bad), true, "still syntactically deliverable: " + bad);
  }
  for (const good of ["buyer@acme.io", "buyer@royalruby.io", "jadedfocus@gmail.com"]) {
    assert.strictEqual(isDisposableEmail(good), false, "not disposable: " + good);
  }
  console.log("PASS isDisposableEmail flags throwaway domains and accepts ordinary ones");

  const app = express();
  app.use(express.json({ limit: "256kb" }));
  const store = wireStorefront(app, { isInternalPayer: () => false, collectorKey: "test-collector-key" });
  const srv = app.listen(0);
  const base = "http://127.0.0.1:" + srv.address().port;
  const post = async (p, body, headers = {}) => {
    const r = await fetch(base + p, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    return { status: r.status, json: await r.json().catch(() => null), retryAfter: r.headers.get("retry-after") };
  };

  try {
    // 2. unpaid intent registration: armed, no email
    resendCalls = [];
    let r = await post("/storefront/register", { tx_or_intent: "unpaid-intent-1", email: "unpaid@acme.io" });
    assert.strictEqual(r.status, 200, "unpaid register 200");
    assert.strictEqual(r.json.ok, true);
    await sleep(300);
    assert(store.state.onboarding["unpaid@acme.io"], "onboarding entry armed for unpaid intent");
    assert.strictEqual(store.state.onboarding["unpaid@acme.io"].t0_sent_at, null, "no T0 sent for unpaid intent");
    assert.strictEqual(resendCalls.length, 0, "ZERO Resend POSTs for an unpaid registration");
    assert.strictEqual(isPaidBacked(store, store.state.onboarding["unpaid@acme.io"]), false, "not paid-backed yet");
    console.log("PASS unpaid intent registration arms the sequence but sends no email");

    // 3. a paid order appears for that tx -> cron pass sends T0 exactly once
    store.state.orders.push({
      tx: "unpaid-intent-1", payer: "0x" + "b".repeat(40), amount_usd: 19,
      product: "contract-review", product_name: "Contract Review", candidates: ["contract-review"], amount_atomic: "19000000",
      matched: true, delivered: true, classification: "external", seen_at: Date.now(),
    });
    store.save();
    await sleep(350);
    let cr = await fetch(base + "/storefront/onboarding-cron?secret=testsecret");
    let cj = await cr.json();
    assert.strictEqual(cr.status, 200, "onboarding cron 200");
    assert.strictEqual(cj.t0, 1, "T0 sent once after payment");
    assert.strictEqual(resendCalls.length, 1, "one Resend POST after payment");
    assert.deepStrictEqual(resendCalls[0].to, ["unpaid@acme.io"], "T0 went to the registered address");
    assert(/90-second integration check/.test(resendCalls[0].subject), "T0 subject");
    assert(store.state.onboarding["unpaid@acme.io"].t0_sent_at, "t0_sent_at recorded");
    cr = await fetch(base + "/storefront/onboarding-cron?secret=testsecret");
    cj = await cr.json();
    assert.strictEqual(cj.t0, 0, "second pass sends nothing");
    assert.strictEqual(resendCalls.length, 1, "no duplicate T0");
    console.log("PASS paid order unlocks T0 exactly once on the next checkOnboarding pass");

    // 4. disposable registration: even with a paid (already delivered) order, never armed, never emailed
    store.state.orders.push({
      tx: "paid-intent-disp", payer: "0x" + "c".repeat(40), amount_usd: 19,
      product: "contract-review", product_name: "Contract Review", candidates: ["contract-review"], amount_atomic: "19000000",
      matched: true, delivered: true, classification: "external", seen_at: Date.now(),
    });
    resendCalls = [];
    r = await post("/storefront/register", { tx_or_intent: "paid-intent-disp", email: "probe@mailinator.com" });
    assert.strictEqual(r.status, 200, "disposable register 200");
    await sleep(300);
    assert.strictEqual(store.state.onboarding["probe@mailinator.com"], undefined, "disposable email never armed");
    assert.strictEqual(resendCalls.length, 0, "no email to disposable domain");
    console.log("PASS disposable address is never armed and never emailed, even for a paid tx");

    // 5. per-IP rate limit on /storefront/register (5 / 10 min -> 429 + Retry-After)
    resendCalls = [];
    const ipA = "203.0.113.7";
    for (let i = 0; i < 5; i++) {
      r = await post("/storefront/register", { tx_or_intent: "rl-intent-" + i, email: `rl${i}@acme.io` }, { "x-forwarded-for": ipA });
      assert.strictEqual(r.status, 200, "register #" + (i + 1) + " allowed");
    }
    r = await post("/storefront/register", { tx_or_intent: "rl-intent-5", email: "rl5@acme.io" }, { "x-forwarded-for": ipA });
    assert.strictEqual(r.status, 429, "6th register from same IP is rate limited");
    assert(/rate limited/i.test(r.json.error), "429 error mentions rate limit");
    assert.strictEqual(r.retryAfter, "600", "Retry-After header 600s");
    r = await post("/storefront/register", { tx_or_intent: "rl-intent-6", email: "rl6@acme.io" }, { "x-forwarded-for": "203.0.113.8" });
    assert.strictEqual(r.status, 200, "another IP is not limited");
    await sleep(300);
    assert.strictEqual(resendCalls.length, 0, "none of the unpaid rate-limit probes sent an email");
    console.log("PASS /storefront/register rate limits 5/10min per IP (429 + Retry-After) and isolates IPs");

    // 6. connector signup: reject undeliverable/disposable, rate limit per IP
    resendCalls = [];
    r = await post("/connector/signup", { name: "Disposable", email: "x@mailinator.com" });
    assert.strictEqual(r.status, 400, "disposable connector signup 400");
    assert.strictEqual(resendCalls.length, 0, "no email for disposable connector signup");
    r = await post("/connector/signup", { name: "Reserved", email: "x@example.com" });
    assert.strictEqual(r.status, 400, "example.com connector signup 400");
    assert.strictEqual(resendCalls.length, 0, "no email for reserved connector signup");

    const ipB = "198.51.100.5";
    for (let i = 0; i < 5; i++) {
      r = await post("/connector/signup", { name: "Connector " + i, email: `conn${i}@acme.io` }, { "x-forwarded-for": ipB });
      assert.strictEqual(r.status, 200, "connector signup #" + (i + 1) + " allowed");
      assert(r.json.code && r.json.code.startsWith("rc_"), "connector code issued");
    }
    assert.strictEqual(resendCalls.length, 5, "one email per accepted connector signup");
    r = await post("/connector/signup", { name: "Connector 6", email: "conn6@acme.io" }, { "x-forwarded-for": ipB });
    assert.strictEqual(r.status, 429, "6th connector signup from same IP is rate limited");
    assert(/rate limited/i.test(r.json.error), "429 error mentions rate limit");
    assert.strictEqual(r.retryAfter, "600", "Retry-After header 600s");
    assert.strictEqual(resendCalls.length, 5, "rate-limited signup sent no email");
    r = await post("/connector/signup", { name: "Connector other", email: "connother@acme.io" }, { "x-forwarded-for": "198.51.100.6" });
    assert.strictEqual(r.status, 200, "another IP is not limited");
    console.log("PASS /connector/signup rejects undeliverable/disposable emails and rate limits 5/10min per IP");
  } finally {
    srv.close();
  }
  await sleep(300);
  console.log("ALL PASS");
  process.exit(0);
})().catch(e => { console.error("FAIL", e); process.exit(1); });
