// Onboarding deliverability guard simulation (Q-20270101005412).
// Mocks Resend; drives the real storefront module + wireStorefront Express app:
//   1. isDeliverableEmail rejects reserved / undeliverable domains (RFC 2606:
//      example.com/.org/.net, .test, .invalid, .localhost) and malformed
//      addresses, and accepts ordinary ones
//   2. entries already in state for undeliverable addresses (the four live
//      ones: a@b.c, attacker-37752@example.com, probe@example.com,
//      test@example.com) are skipped by checkOnboarding with ZERO Resend POSTs
//   3. POST /storefront/register with an undeliverable email returns 200 but
//      arms no onboarding entry and sends no email
//   4. POST /storefront/register with a deliverable email still arms and sends T0
//   5. machine registrations (https callback_url) are unaffected
//   6. armOnboarding itself refuses undeliverable emails and still arms webhooks
// Run: node test-onboarding-undeliverable.sim.js
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const DATA_DIR = path.join(os.tmpdir(), "storefront-onboard-test-" + process.pid);
fs.rmSync(DATA_DIR, { recursive: true, force: true });
fs.mkdirSync(DATA_DIR, { recursive: true });
process.env.STOREFRONT_DATA_FILE = DATA_DIR;
process.env.REPORT_CRON_SECRET = "testsecret";
process.env.RESEND_API_KEY = "test-key";

const LIVE_BAD = ["a@b.c", "attacker-37752@example.com", "probe@example.com", "test@example.com"];
const now = Date.now();
const twoDaysAgo = now - 2 * 86400000;
const seed = {
  onboarding: {},
  // Q-20270101005357: T0 email now requires a paid-backed registration, so the
  // "good" registration below is seeded with an already-delivered paid order.
  orders: [{
    tx: "intent-good-001", payer: "0x" + "a".repeat(40), amount_usd: 19,
    product: "contract-review", product_name: "Contract Review",
    matched: true, delivered: true, classification: "external", seen_at: twoDaysAgo,
  }],
  delivered: { "intent-good-001": { email: "buyer@acme.io", sent_at: twoDaysAgo, email_id: "seed" } },
};
for (const e of LIVE_BAD) {
  seed.onboarding[e] = {
    registered_at: twoDaysAgo, t0_sent_at: null, t1_sent_at: null, t7_sent_at: null,
    t0_due_at: twoDaysAgo, t1_due_at: twoDaysAgo, t7_due_at: twoDaysAgo,
    source: "register", tx: "seed-" + e,
  };
}
fs.writeFileSync(path.join(DATA_DIR, "storefront.json"), JSON.stringify(seed));

const assert = require("assert");
const express = require("express");
const { wireStorefront, makeStore, armOnboarding, checkOnboarding, isDeliverableEmail } = require("./storefront.js");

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
  // 1. deliverable-address predicate
  for (const bad of [...LIVE_BAD, "x@foo.test", "y@invalid.invalid", "z@sub.example.org", "w@localhost.local", "no-at-sign", "a@@b.com", "a@b..com", "a@-b.com", "a@b.c", ""]) {
    assert.strictEqual(isDeliverableEmail(bad), false, `undeliverable: ${bad}`);
  }
  for (const good of ["buyer@royalruby.io", "jadedfocus@gmail.com", "agent@acme.io", "dev+tag@sub.acme.co"]) {
    assert.strictEqual(isDeliverableEmail(good), true, `deliverable: ${good}`);
  }
  console.log("PASS isDeliverableEmail rejects reserved/malformed addresses and accepts real ones");

  // 2. pre-existing undeliverable entries are skipped by checkOnboarding (zero Resend POSTs)
  const store = makeStore();
  let out = await checkOnboarding(store, "test-key", () => {});
  assert.strictEqual(out.checked, 4, "checked 4 seeded entries");
  assert.strictEqual(out.skipped, 4, "all 4 undeliverable entries skipped");
  assert.strictEqual(out.failed, 0, "no failed sends");
  assert.strictEqual(resendCalls.length, 0, "ZERO Resend POSTs for undeliverable entries");
  console.log("PASS checkOnboarding skips 4 pre-existing undeliverable entries with zero Resend POSTs");

  // 3. armOnboarding refuses undeliverable emails, still arms webhooks
  for (const bad of LIVE_BAD) {
    const r = armOnboarding(store, bad, { product: null, tx: "arm-" + bad, source: "test" });
    assert.strictEqual(r, null, "armOnboarding refuses " + bad);
  }
  const hook = armOnboarding(store, "https://example.invalid/hook", { product: null, tx: "arm-hook", source: "test", callback_url: "https://example.invalid/hook" });
  assert(hook && hook.channel === "webhook", "webhook onboarding still arms");
  console.log("PASS armOnboarding refuses undeliverable emails and still arms https webhooks");

  // 4. HTTP: register with undeliverable email → 200, no onboarding, no email;
  //    register with deliverable email → 200, armed, T0 sent
  const app = express();
  app.use(express.json({ limit: "256kb" }));
  const live = wireStorefront(app, { isInternalPayer: () => false, collectorKey: "test-collector-key" });
  const srv = app.listen(0);
  const base = "http://127.0.0.1:" + srv.address().port;
  try {
    let r = await fetch(base + "/storefront/register", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ tx_or_intent: "intent-bad-001", email: "probe@example.com" }),
    });
    let j = await r.json();
    assert.strictEqual(r.status, 200, "register returns 200");
    assert.strictEqual(j.ok, true, "register ok true");
    await sleep(300);
    assert.strictEqual(live.state.onboarding["probe@example.com"].tx, "seed-probe@example.com", "existing undeliverable entry untouched — no new arm");
    assert.strictEqual(live.state.onboarding["probe@example.com"].t0_sent_at, null, "undeliverable entry never sent");
    assert.strictEqual(Object.keys(live.state.onboarding).length, 4, "register added no onboarding entry (4 seeded only)");
    assert.strictEqual(resendCalls.filter(c => c.to.includes("probe@example.com")).length, 0, "no email sent to example.com");
    console.log("PASS POST /storefront/register with undeliverable email arms nothing and sends nothing");

    r = await fetch(base + "/storefront/register", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ tx_or_intent: "intent-good-001", email: "buyer@acme.io" }),
    });
    j = await r.json();
    assert.strictEqual(r.status, 200, "register good email 200");
    assert.strictEqual(j.ok, true, "register good email ok");
    for (let i = 0; i < 20 && resendCalls.length === 0; i++) await sleep(50);
    assert(live.state.onboarding["buyer@acme.io"] && live.state.onboarding["buyer@acme.io"].t0_sent_at, "onboarding armed and T0 sent for deliverable email");
    assert.strictEqual(resendCalls.length, 1, "exactly one Resend POST");
    assert.deepStrictEqual(resendCalls[0].to, ["buyer@acme.io"], "T0 went to the deliverable address only");
    assert(resendCalls[0].subject.includes("90-second integration check"), "T0 subject");
    console.log("PASS POST /storefront/register with deliverable email still arms and sends T0");

    // 5. machine registration (webhook) unaffected
    r = await fetch(base + "/storefront/register", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ tx_or_intent: "intent-machine-001", agent_id: "agent-9", callback_url: "https://example.invalid/hook" }),
    });
    j = await r.json();
    assert.strictEqual(r.status, 200, "machine register 200");
    assert.strictEqual(j.channel, "webhook", "machine channel webhook");
    assert(live.state.onboarding["https://example.invalid/hook"] && live.state.onboarding["https://example.invalid/hook"].channel === "webhook", "machine onboarding armed");
    console.log("PASS machine registration (https callback_url) unaffected");
  } finally {
    srv.close();
  }
  await sleep(300);
  console.log("ALL PASS");
  process.exit(0);
})().catch(e => { console.error("FAIL", e); process.exit(1); });
