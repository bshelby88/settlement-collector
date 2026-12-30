// USDC atomic decoding + crawler payer classification sim test.
// Covers Q-20261216182925-2 (amount parse from chain receipt) and
// Q-20261216182922 (dust-scatter payers are crawler, never external revenue).
// No network, no secrets.
"use strict";
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const {
  toAtomic, atomicToUsd, atomicToDecimalString, usdToAtomic, parseUsdAmount,
  decodeUsdcTransferLog, findUsdcTransfer,
} = require("./usdc-amount");
const { loadCrawlerWallets, ADDR_RE } = require("./crawler-wallets");
const { classifyPayer } = require("./payer-class");
const { settledAmount, chainCorrection } = require("./chain-truth");
const { resolveUsdcTransfer } = require("./ingest-chain");

// ---- usdc-amount: BigInt / atomic math ----
assert.strictEqual(toAtomic("0x1388"), 5000n);
assert.strictEqual(toAtomic("0x0000000000000000000000000000000000000000000000000000000000001388"), 5000n);
assert.strictEqual(toAtomic("0x"), 0n);
assert.strictEqual(toAtomic(""), 0n);
assert.strictEqual(toAtomic("5000"), 5000n);
assert.strictEqual(toAtomic(5000n), 5000n);
assert.strictEqual(toAtomic(5000), 5000n);
assert.throws(() => toAtomic(-1));
assert.throws(() => toAtomic("1.5"));

assert.strictEqual(atomicToUsd(5000n), 0.005);
assert.strictEqual(atomicToDecimalString(5000n), "0.005000");
assert.strictEqual(atomicToDecimalString(7021n), "0.007021");
assert.strictEqual(atomicToUsd("0"), 0);
assert.strictEqual(usdToAtomic(0.005), 5000n);

// parseUsdAmount tolerates numbers, decimal strings, currency strings and hex atoms
assert.strictEqual(parseUsdAmount("$0.005"), 0.005);
assert.strictEqual(parseUsdAmount("0.005 USDC"), 0.005);
assert.strictEqual(parseUsdAmount(0.005), 0.005);
assert.strictEqual(parseUsdAmount("0x1388"), 0.005);
assert.strictEqual(parseUsdAmount(null), 0);
assert.strictEqual(parseUsdAmount("garbage"), 0);
assert.strictEqual(parseUsdAmount(0), 0);

// ---- fixture receipt: 2 logs, first is EIP-3009 AuthorizationUsed (data 0x), second is Transfer ----
const fixture = JSON.parse(fs.readFileSync(
  path.join(__dirname, "fixtures", "nft-alpha-tx-0x729dae8e.receipt.json"), "utf8"));
const receipt = fixture.result;
const TX = receipt.transactionHash;
const CANONICAL = "0x9b8a27e03ceba490953cda8ab1291c0e13baf72f";

assert.strictEqual(decodeUsdcTransferLog(receipt.logs[0]), null, "AuthorizationUsed log is not a Transfer");
const transfer = decodeUsdcTransferLog(receipt.logs[1]);
assert.ok(transfer, "Transfer log decodes");
assert.strictEqual(transfer.amount_atomic, "5000");
assert.strictEqual(transfer.amount_usd, 0.005);
assert.strictEqual(transfer.to.toLowerCase(), CANONICAL);
assert.strictEqual(transfer.transaction_hash, TX.toLowerCase());
assert.ok(/^0x[0-9a-f]{40}$/.test(transfer.from));

assert.strictEqual(findUsdcTransfer(receipt.logs, { to: CANONICAL }).amount_usd, 0.005);
assert.strictEqual(findUsdcTransfer(receipt.logs, { to: "0x" + "0".repeat(40) }), null);

// ---- chain-truth: seeded correction for the nft-alpha tx ----
assert.strictEqual(settledAmount({ tx: TX, price_usd: 0 }), 0.005);
assert.strictEqual(settledAmount({ tx: TX, price_usd: 0.02 }), 0.005, "receipt correction beats telemetry price");
assert.strictEqual(chainCorrection({ tx: TX }).block, 70542265);
assert.strictEqual(settledAmount({ tx: "0x" + "c".repeat(64), price_usd: 0, amount_atomic: "0x1388" }), 0.005, "atomic fallback");
assert.strictEqual(settledAmount({ tx: "0x" + "d".repeat(64), price_usd: "$0.005" }), 0.005, "string price");
assert.strictEqual(settledAmount({ tx: "0x" + "e".repeat(64), price_usd: 0 }), 0, "unknown zero stays zero");

// ---- ingest-chain: resolveUsdcTransfer trusts only the receipt ----
(async () => {
  const calls = [];
  const rpcFn = async (method, params) => {
    calls.push([method, params]);
    if (method === "eth_getTransactionReceipt") return { result: receipt };
    if (method === "eth_getBlockByNumber") return { result: { timestamp: "0x67700000" } };
    throw new Error("unexpected rpc " + method);
  };
  const t = await resolveUsdcTransfer(TX, { rpcFn, payTo: CANONICAL });
  assert.strictEqual(t.tx, TX.toLowerCase());
  assert.strictEqual(t.amount_atomic, "5000");
  assert.strictEqual(t.amount_usd, 0.005);
  assert.strictEqual(t.payee, CANONICAL);
  assert.ok(/^0x[0-9a-f]{40}$/.test(t.payer));
  assert.strictEqual(t.ts, 0x67700000 * 1000);
  assert.ok(calls.some(c => c[0] === "eth_getTransactionReceipt"));

  // wrong payTo -> throws, never returns a different recipient's transfer
  let threw = false;
  try { await resolveUsdcTransfer(TX, { rpcFn, payTo: "0x" + "1".repeat(40) }); } catch { threw = true; }
  assert.ok(threw, "no USDC transfer to the given payTo -> throws");

  // reverted tx -> throws
  const revertRpc = async () => ({ result: { ...receipt, status: "0x0" } });
  threw = false;
  try { await resolveUsdcTransfer(TX, { rpcFn: revertRpc, payTo: CANONICAL }); } catch { threw = true; }
  assert.ok(threw, "reverted tx -> throws");

  // bad tx hash -> throws without rpc
  threw = false;
  try { await resolveUsdcTransfer("0x1234", { rpcFn, payTo: CANONICAL }); } catch { threw = true; }
  assert.ok(threw, "bad tx hash -> throws");

  // ---- crawler-wallets registry ----
  const list = loadCrawlerWallets({ file: path.join(__dirname, "crawler-wallets.json"), env: "" });
  assert.ok(list.includes("0x4c29ec4f680ca88d0019edbfe3a8ff5c80499494"));
  assert.ok(list.includes("0x35112b3096f50114acd79ab2c0abf059209e3f88"));
  assert.ok(list.includes("0xaec21686e15645388bc79973b0c84232f25bd7a1"));
  // 2026-12-30: sixth dust-scatter payer + the two wallets it funded
  assert.ok(list.includes("0xeda6e1203f26d0e68a0d57c10317ae03a093d776"));
  assert.ok(list.includes("0xe9a66cff574dec4115d1b9007311f19f22e21f19"));
  assert.ok(list.includes("0x8190ee92eb5ec5b7ad2cb3cd4634b32977650f73"));
  assert.ok(list.every(a => ADDR_RE.test(a)), "all lowercase 0x+40 hex");
  const withEnv = loadCrawlerWallets({ file: path.join(__dirname, "crawler-wallets.json"), env: "0xABCDEF0000000000000000000000000000000001, not-an-address" });
  assert.ok(withEnv.includes("0xabcdef0000000000000000000000000000000001"), "env entries normalized + merged");
  assert.strictEqual(withEnv.length, list.length + 1, "invalid env entry ignored");
  // Every known crawler payer classifies as crawler, never external
  for (const c of list) {
    assert.strictEqual(classifyPayer(c, {}, { internal: new Set(), crawlers: list }).class, "crawler", c + " must classify crawler");
  }

  // ---- payer-class: internal > manual crawler > profiled crawler > external ----
  const crawler = "0x4c29ec4f680ca88d0019edbfe3a8ff5c80499494";
  const other = "0x1111111111111111111111111111111111111111";
  const internalW = "0xfbc0eb7811d477e55261d956df39f0046e192240";
  assert.strictEqual(classifyPayer(internalW, {}, { internal: new Set([internalW]), crawlers: new Set([crawler]) }).class, "internal");
  assert.strictEqual(classifyPayer(crawler, {}, { internal: new Set([internalW]), crawlers: new Set([crawler]) }).class, "crawler");
  assert.strictEqual(classifyPayer(crawler.toUpperCase().replace("0X", "0x"), {}, { internal: new Set([internalW]), crawlers: new Set([crawler]) }).class, "crawler", "case-insensitive");
  assert.strictEqual(classifyPayer(other, {}, { internal: new Set([internalW]), crawlers: new Set([crawler]) }).class, "external");
  assert.strictEqual(classifyPayer(other, { [other]: { distinct_payees: 5, complete: false } }, { internal: new Set(), crawlers: new Set() }).class, "crawler", "profile fan-out >= 5");
  assert.strictEqual(classifyPayer(other, { [other]: { distinct_payees: 4, complete: true } }, { internal: new Set(), crawlers: new Set() }).class, "external");
  assert.strictEqual(classifyPayer(other, { [other]: { distinct_payees: 4, complete: false } }, { internal: new Set(), crawlers: new Set() }).profile_known, false, "partial low count is inconclusive");
  assert.strictEqual(classifyPayer("", {}, { internal: new Set(), crawlers: new Set() }).class, "unattributed");

  console.log("usdc-amount + crawler-class sim: ALL PASS");
})().catch((e) => { console.error(e); process.exit(1); });
