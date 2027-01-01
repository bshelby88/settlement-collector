// Multi-use 10-call pack credit simulation (Q-20261209215158).
// Mocks Base RPC + Resend; drives the real wireStorefront Express app:
//   1. one $0.05 on-chain transfer matches contract-eye-pack-10 and grants
//      calls_total=10 / calls_remaining=10 / expiry
//   2. GET /storefront/credits/:code verifies without consuming
//   3. ten POST /redeem calls each decrement calls_remaining by exactly 1
//   4. the 11th call is rejected (409) and cannot decrement below 0
//   5. an expired pack is rejected with 409 and its counter is unchanged
//   6. a one-time contract-review credit still rejects replay after one redeem
//   7. unknown/forged codes never pass
//   8. Q-20261231182411: redeem requires an EIP-191 payer signature; missing /
//      wrong-signer / wrong-message signatures are rejected 403 and consume nothing
// Run: node test-pack-credit.sim.js
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const DATA_DIR = path.join(os.tmpdir(), "storefront-pack-test-" + process.pid);
fs.rmSync(DATA_DIR, { recursive: true, force: true });
process.env.STOREFRONT_DATA_FILE = DATA_DIR; // DIRECTORY; storefront.json is joined inside
process.env.REPORT_CRON_SECRET = "testsecret";
process.env.RESEND_API_KEY = "test-key";

const assert = require("assert");
const express = require("express");
const { privateKeyToAccount } = require("viem/accounts");
const { wireStorefront, CATALOG, claimCode, creditRedeemMessage } = require("./storefront.js");

const CANONICAL = "9b8a27e03ceba490953cda8ab1291c0e13baf72f";
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const signer = privateKeyToAccount("0x" + "11".repeat(32));
const otherSigner = privateKeyToAccount("0x" + "22".repeat(32));
const PAYER = signer.address.toLowerCase(); // paying address in the simulated Transfer logs
const H0 = 3_000_000;

let head = H0;
const pending = [];
const served = new Set();
function addTransfer(tx, block, atomic) {
  pending.push({
    blockNumber: "0x" + block.toString(16),
    transactionHash: tx,
    topics: [TRANSFER_TOPIC, "0x" + PAYER.slice(2).padStart(64, "0"), "0x" + CANONICAL.padStart(64, "0")],
    data: "0x" + atomic.toString(16).padStart(64, "0"),
  });
}

const TX_PACK = "0x" + "a".repeat(64);
const TX_EXPIRED = "0x" + "e".repeat(64);
const TX_ONETIME = "0x" + "c".repeat(64);
addTransfer(TX_PACK, H0 - 5, 50000);      // $0.05 = 10 x $0.005
addTransfer(TX_EXPIRED, H0 - 4, 50000);  // second pack, expired in test
addTransfer(TX_ONETIME, H0 - 3, 19000000); // $19 contract-review one-time credit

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
  const rpc = JSON.parse(opts.body);
  const reply = (result) => new Response(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }), { status: 200, headers: { "content-type": "application/json" } });
  if (rpc.method === "eth_blockNumber") return reply("0x" + head.toString(16));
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
const store = wireStorefront(app, { isInternalPayer: () => false, collectorKey: "test-collector-key" });
const srv = app.listen(0);
const base = "http://127.0.0.1:" + srv.address().port;
const json = (r) => r.json();
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const postRedeem = async (code, tx, agent_id = "test-agent", signerOpt = signer) => {
  const signature = signerOpt ? await signerOpt.signMessage({ message: creditRedeemMessage({ tx }) }) : undefined;
  return fetch(base + `/storefront/credits/${encodeURIComponent(code)}/redeem`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ agent_id, ...(signature ? { signature } : {}) }),
  });
};
const getCredit = (code) => fetch(base + `/storefront/credits/${encodeURIComponent(code)}`);

(async () => {
  assert.strictEqual(CATALOG["contract-eye-pack-10"].price_usd, 0.05, "pack price is 10 x $0.005");
  assert.strictEqual(CATALOG["contract-eye-pack-10"].credit_calls, 10, "pack grants 10 calls");

  // 1. on-chain $0.05 transfer matches the pack and grants 10 credits
  const scan = await json(await fetch(base + "/storefront/scan?secret=testsecret"));
  assert.strictEqual(scan.ok, true, "scan ok");
  const packOrder = store.state.orders.find(o => o.tx === TX_PACK);
  assert(packOrder, "pack order stored");
  assert.strictEqual(packOrder.matched, true, "pack order matched");
  assert.strictEqual(packOrder.product, "contract-eye-pack-10", "product = contract-eye-pack-10");
  assert.strictEqual(packOrder.calls_total, 10, "pack purchase grants calls_total=10");
  assert.strictEqual(packOrder.calls_remaining, 10, "pack purchase grants calls_remaining=10");
  assert(Date.parse(packOrder.credit_expires_at) > Date.now(), "pack has a future expiry");
  assert.strictEqual(resendCalls.length, 0, "no email is sent without registration");
  console.log("PASS pack purchase grants 10 credits (calls_total=10, calls_remaining=10)");

  const code = packOrder.claim_code || claimCode(packOrder.tx);
  let r = await getCredit(code);
  let j = await r.json();
  assert.strictEqual(r.status, 200);
  assert.strictEqual(j.multi_use, true);
  assert.strictEqual(j.calls_total, 10);
  assert.strictEqual(j.calls_remaining, 10);
  assert.strictEqual(j.expired, false);
  assert.strictEqual(j.redeemed, false);
  assert.strictEqual(j.ownership_proof && j.ownership_proof.required, true, "GET advertises required ownership proof");
  assert.strictEqual(j.ownership_proof.message, creditRedeemMessage({ tx: TX_PACK }), "GET returns the exact message to sign");
  console.log("PASS GET /storefront/credits verifies pack without consuming (calls_remaining=10)");

  // 2b. Q-20261231182411: ownership proof is required before any call is consumed
  r = await postRedeem(code, TX_PACK, "no-signature", null);
  j = await r.json();
  assert.strictEqual(r.status, 403, "missing signature rejected with 403");
  assert.strictEqual(j.ownership_required, true);
  assert.strictEqual(j.reason, "missing_signature");
  assert.strictEqual(packOrder.calls_remaining, 10, "missing signature consumes nothing");
  r = await postRedeem(code, TX_PACK, "wrong-signer", otherSigner);
  j = await r.json();
  assert.strictEqual(r.status, 403, "signature from a different address rejected with 403");
  assert.strictEqual(j.reason, "signer_mismatch");
  assert.strictEqual(packOrder.calls_remaining, 10, "wrong signer consumes nothing");
  r = await postRedeem(code, TX_ONETIME, "wrong-message", signer);
  j = await r.json();
  assert.strictEqual(r.status, 403, "signature over a different tx's message rejected with 403");
  assert.strictEqual(packOrder.calls_remaining, 10, "wrong-message signature consumes nothing");
  console.log("PASS redeem requires an EIP-191 signature from the paying address (403, zero consumption)");

  // 3. each redeem decrements by exactly 1
  for (let i = 1; i <= 10; i++) {
    r = await postRedeem(code, TX_PACK);
    j = await r.json();
    assert.strictEqual(r.status, 200, `redeem ${i} status 200`);
    assert.strictEqual(j.ok, true, `redeem ${i} ok`);
    assert.strictEqual(j.calls_remaining, 10 - i, `redeem ${i} leaves ${10 - i}`);
  }
  assert.strictEqual(packOrder.calls_remaining, 0, "in-memory counter reaches 0");
  assert.strictEqual(packOrder.credit_redemptions.length, 10, "all 10 redemptions audited");
  assert(packOrder.credit_redemptions.every(x => x.ownership === "eip191-personal_sign" && x.signer === PAYER),
    "every redemption records the verified payer signature");
  console.log("PASS 10 sequential redeems decremented 10 -> 9 -> ... -> 0");

  // 4. 11th call and replay are rejected
  r = await postRedeem(code, TX_PACK);
  j = await r.json();
  assert.strictEqual(r.status, 409, "11th call rejected with 409");
  assert.strictEqual(j.ok, false);
  assert.strictEqual(j.error, "credit exhausted");
  assert.strictEqual(packOrder.calls_remaining, 0, "11th call did not decrement below 0");

  r = await postRedeem(code, TX_PACK);
  j = await r.json();
  assert.strictEqual(r.status, 409, "replayed call stays rejected");
  assert.strictEqual(j.error, "credit exhausted");
  console.log("PASS 11th + replayed calls rejected with 409 (calls_remaining stays 0)");

  // 5. expired pack cannot pass and its counter is unchanged
  const expiredOrder = store.state.orders.find(o => o.tx === TX_EXPIRED);
  assert(expiredOrder && expiredOrder.calls_remaining === 10, "second pack granted 10");
  expiredOrder.credit_expires_at = new Date(Date.now() - 1000).toISOString();
  const expiredCode = expiredOrder.claim_code || claimCode(expiredOrder.tx);
  r = await getCredit(expiredCode);
  j = await r.json();
  assert.strictEqual(j.expired, true, "GET reports expired pack");
  r = await postRedeem(expiredCode, TX_EXPIRED);
  j = await r.json();
  assert.strictEqual(r.status, 409, "expired pack rejected with 409");
  assert.strictEqual(j.error, "credit expired");
  assert.strictEqual(expiredOrder.calls_remaining, 10, "expired redeem does not decrement");
  console.log("PASS expired pack rejected with 409 (calls_remaining stays 10)");

  // 6. one-time credit replay protection remains intact
  const oneOrder = store.state.orders.find(o => o.tx === TX_ONETIME);
  assert(oneOrder && oneOrder.product === "contract-review", "one-time contract-review order exists");
  const oneCode = oneOrder.claim_code || claimCode(oneOrder.tx);
  r = await postRedeem(oneCode, TX_ONETIME);
  j = await r.json();
  assert.strictEqual(r.status, 200, "first one-time redeem succeeds");
  assert.strictEqual(j.ok, true);
  r = await postRedeem(oneCode, TX_ONETIME);
  j = await r.json();
  assert.strictEqual(r.status, 409, "replayed one-time credit rejected");
  assert.strictEqual(j.error, "credit already redeemed");
  console.log("PASS one-time credit replay rejected with 409 (credit already redeemed)");

  // 7. unknown/forged codes never pass
  r = await getCredit("RAEN-0000000000");
  assert.strictEqual(r.status, 404, "unknown GET code 404");
  r = await postRedeem("RAEN-0000000000", TX_PACK);
  assert.strictEqual(r.status, 404, "unknown redeem code 404");
  r = await postRedeem("not-a-code", TX_PACK);
  assert.strictEqual(r.status, 404, "malformed redeem code 404");
  console.log("PASS unknown/forged codes rejected with 404");

  // Persisted state is durable (debounced save settles)
  await sleep(500);
  const disk = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "storefront.json"), "utf8"));
  const diskPack = disk.orders.find(o => o.tx === TX_PACK);
  assert(diskPack && diskPack.calls_remaining === 0, "persisted calls_remaining=0");
  assert.strictEqual(diskPack.credit_redemptions.length, 10, "persisted 10 redemption records");
  console.log("PASS persisted state shows calls_remaining=0 with 10 redemption records");

  srv.close();
  console.log("ALL PACK CREDIT SIM CHECKS PASS (8/8)");
  process.exit(0);
})().catch(e => { console.error("SIM FAIL:", e.stack || e.message); process.exit(1); });
