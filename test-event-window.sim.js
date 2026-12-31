// Event-window retention sim test (Q-20261231090650 / Audit D 2026-12-31).
// /ledger.json, /stats, /receipts and delivery-binding read the in-memory event list.
// Challenge events (99% of traffic) must be capped without ever evicting a
// settled/delivery/failed/retry event. No network, no secrets.
const assert = require("assert");
const { DEFAULT_MAX_CHALLENGES, countChallenges, trimEvents, parseEventLog } = require("./event-window");

function ch(i) { return { service: "s", event: "challenge", route: "/r", ts: i }; }
function st(i) { return { service: "s", event: "settled", route: "/r", tx: "0x" + String(i).padStart(64, "0"), payer: "0x" + "a".repeat(40), ts: i }; }

// 1. Under the cap: nothing changes (same array)
{
  const list = [st(1), ch(2), ch(3)];
  assert.strictEqual(trimEvents(list, 5), list);
  assert.strictEqual(countChallenges(list), 2);
}

// 2. Over the cap: only the oldest challenge events are dropped; every settled event kept in order
{
  const list = [st(1), ch(2), ch(3), st(4), ch(5), ch(6), st(7)];
  const out = trimEvents(list, 2);
  assert.deepStrictEqual(out.map(e => e.ts), [1, 4, 5, 6, 7], "oldest challenges (2,3) dropped; settled 1,4,7 kept");
  assert.strictEqual(countChallenges(out), 2);
  assert.strictEqual(out.filter(e => e.event === "settled").length, 3);
}

// 3. Never evicts other non-challenge kinds either (delivery, failed, retry, settled-unverified)
{
  const list = [
    { event: "failed", ts: 1 }, { event: "delivery", ts: 2 }, { event: "retry", ts: 3 },
    { event: "settled-unverified", ts: 4 }, ch(5), ch(6), ch(7),
  ];
  const out = trimEvents(list, 1);
  assert.deepStrictEqual(out.map(e => e.ts), [1, 2, 3, 4, 7]);
}

// 4. parseEventLog: same retention over a raw JSONL log, skips corrupt lines, preserves order
{
  const lines = [
    JSON.stringify(st(1)), JSON.stringify(ch(2)), "not json", JSON.stringify(st(3)),
    JSON.stringify(ch(4)), JSON.stringify(ch(5)), JSON.stringify({ event: "delivery", ts: 6 }),
  ];
  const out = parseEventLog(lines.join("\n") + "\n", 2);
  assert.deepStrictEqual(out.map(e => e.ts), [1, 3, 4, 5, 6]);
  assert.strictEqual(countChallenges(out), 2);
  assert.deepStrictEqual(parseEventLog("", 2), []);
  assert.deepStrictEqual(parseEventLog(null, 2), []);
}

// 5. The live-log failure mode: 155k lines, ~185 settled, only ~30 settled inside the last 20k lines.
//    Old behaviour (slice(-20000)) lost 155 settled events. New behaviour keeps all 185.
{
  const total = 155430, settledAt = new Set();
  for (let i = 0; i < 185; i++) settledAt.add(Math.floor((i + 1) * total / 186));
  const lines = [];
  for (let i = 0; i < total; i++) lines.push(JSON.stringify(settledAt.has(i) ? st(i) : ch(i)));
  const text = lines.join("\n") + "\n";
  const oldWindow = text.split("\n").filter(Boolean).slice(-20000).map(l => JSON.parse(l));
  const oldSettled = oldWindow.filter(e => e.event === "settled").length;
  const out = parseEventLog(text, DEFAULT_MAX_CHALLENGES);
  assert.ok(oldSettled < 60, `old window really did lose most settlements (got ${oldSettled})`);
  assert.strictEqual(out.filter(e => e.event === "settled").length, 185, "all 185 settlements survive");
  assert.strictEqual(countChallenges(out), DEFAULT_MAX_CHALLENGES, "challenge window still capped");
}

console.log("event-window sim: ALL PASS (challenge cap, money events immortal, parse, 155k-line replay)");
