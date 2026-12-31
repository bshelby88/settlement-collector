// Simulation + unit test for the /hit beacon UA classification (IDEA-P3, beacon v0).
//   1. classifyUserAgent(): human browsers vs search/AI/social/monitoring/CLI/headless bots
//      (incl. the CUBOT phone false-positive guard and empty/unrecognized -> unknown)
//   2. /hit writes class/kind/label into the hit log and returns the 1x1 gif
//   3. /hits.json splits human vs bot, keeps legacy by_src/total, and reclassifies
//      legacy rows (only `ua`) at read time, preserving class_stored on disagreement
// Run: node test-hit-ua-class.sim.js
process.env.REPORT_CRON_SECRET = "testsecret";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const express = require("express");
const { classifyUserAgent, summarizeHits } = require("./ua-class");
const { wireHitBeacon } = require("./hit-beacon");

// ---- 1. classifier unit cases ----
const HUMAN = [
  ["Chrome Windows", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36", "Chrome"],
  ["Safari macOS", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Safari/605.1.15", "Safari"],
  ["Firefox Linux", "Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0", "Firefox"],
  ["Edge", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0", "Edge"],
  ["Samsung Internet", "Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/25.0 Chrome/121.0.0.0 Mobile Safari/537.36", "Samsung Internet"],
  ["iOS Safari", "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1", "Safari"],
  ["CUBOT phone (contains BOT)", "Mozilla/5.0 (Linux; Android 10; CUBOT X30) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36", "Chrome"],
];
for (const [name, ua, label] of HUMAN) {
  const c = classifyUserAgent(ua);
  assert.strictEqual(c.class, "human", name + " -> human (got " + JSON.stringify(c) + ")");
  assert.strictEqual(c.kind, "browser", name + " -> kind browser");
  assert.strictEqual(c.label, label, name + " -> label " + label);
}

const BOT = [
  ["HeadlessChrome", "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36", "headless", "headless-browser"],
  ["ClaudeBot", "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)", "ai-crawler", "ai-crawler"],
  ["GPTBot", "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)", "ai-crawler", "ai-crawler"],
  ["PerplexityBot", "Mozilla/5.0 (compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)", "ai-crawler", "ai-crawler"],
  ["meta-webindexer (live UA)", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36 (compatible; meta-webindexer/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/web-crawlers))", "ai-crawler", "ai-crawler"],
  ["Googlebot", "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)", "search-crawler", "search-crawler"],
  ["Bingbot", "Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)", "search-crawler", "search-crawler"],
  ["PetalBot", "Mozilla/5.0 (Linux; Android 7.0;) AppleWebKit/537.36 (KHTML, like Gecko) Mobile Safari/537.36 (compatible; PetalBot;+https://webmaster.petalsearch.com/site/petalbot)", "search-crawler", "search-crawler"],
  ["facebookexternalhit", "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)", "social-preview", "link-preview"],
  ["Slackbot", "Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)", "social-preview", "link-preview"],
  ["UptimeRobot", "Mozilla/5.0+(compatible; UptimeRobot/2.0; http://www.uptimerobot.com/)", "monitoring", "monitoring"],
  ["curl", "curl/8.18.0", "cli", "cli-http-client"],
  ["wget", "Wget/1.21.4", "cli", "cli-http-client"],
  ["python-requests", "python-requests/2.31.0", "http-library", "http-library"],
  ["Go-http-client", "Go-http-client/1.1", "http-library", "http-library"],
  ["axios", "axios/1.6.0", "http-library", "http-library"],
  ["node", "node", "http-library", "http-library"],
  ["Playwright", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Playwright/1.49", "headless", "headless-browser"],
  ["Electron", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) myapp/1.0.0 Chrome/120.0.0.0 Electron/28.0.0 Safari/537.36", "headless", "headless-browser"],
  ["generic camel Bot", "SomeBot/1.0 (+https://example.com)", "generic-bot", "generic-bot"],
  ["generic crawler", "crawler", "generic-bot", "generic-bot"],
  ["generic spider", "Mozilla/5.0 (compatible; spider)", "generic-bot", "generic-bot"],
];
for (const [name, ua, kind, label] of BOT) {
  const c = classifyUserAgent(ua);
  assert.strictEqual(c.class, "bot", name + " -> bot (got " + JSON.stringify(c) + ")");
  assert.strictEqual(c.kind, kind, name + " -> kind " + kind);
  assert.strictEqual(c.label, label, name + " -> label " + label);
}

const UNKNOWN = [
  ["empty", "", "empty", "no-user-agent"],
  ["blank spaces", "   ", "empty", "no-user-agent"],
  ["null", null, "empty", "no-user-agent"],
  ["bare Mozilla", "Mozilla/5.0", "other", "unrecognized"],
  ["opaque tool", "weird-tool/0.1", "other", "unrecognized"],
];
for (const [name, ua, kind, label] of UNKNOWN) {
  const c = classifyUserAgent(ua);
  assert.strictEqual(c.class, "unknown", name + " -> unknown (got " + JSON.stringify(c) + ")");
  assert.strictEqual(c.kind, kind, name + " -> kind " + kind);
  assert.strictEqual(c.label, label, name + " -> label " + label);
}

// ---- 2 + 3. endpoint behaviour over a real express app ----
(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hit-beacon-test-"));
  const hitLog = path.join(dir, "hit-log.jsonl");
  // two LEGACY rows written before classification existed (no class/kind/label)
  fs.writeFileSync(hitLog, [
    JSON.stringify({ ts: "2026-12-29T05:58:59.719Z", src: "mcp-clients", ref: "", ua: "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)" }),
    JSON.stringify({ ts: "2026-12-17T00:31:37.501Z", src: "index", ref: "https://raen-agent-directory-2fujsco1v.vercel.app/", ua: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36" }),
  ].join("\n") + "\n");

  const app = express();
  wireHitBeacon(app, { hitLogPath: hitLog });
  const srv = app.listen(0);
  const base = "http://127.0.0.1:" + srv.address().port;

  const hit = (src, ua) => fetch(base + "/hit?src=" + encodeURIComponent(src), { headers: ua ? { "user-agent": ua } : {} });
  // raw http request with an EMPTY user-agent (fetch would send its default "node" UA)
  const rawHit = (src, uaHeader) => new Promise((resolve, reject) => {
    http.get(base + "/hit?src=" + encodeURIComponent(src), { headers: { "user-agent": uaHeader } }, (res) => { res.resume(); res.on("end", resolve); }).on("error", reject);
  });
  const json = async (p) => (await fetch(base + p)).json();

  const r1 = await hit("crewai-agents", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36");
  assert.strictEqual(r1.status, 200, "/hit returns 200");
  assert.strictEqual(r1.headers.get("cache-control"), "no-store, max-age=0", "/hit no-store");
  assert.strictEqual(r1.headers.get("access-control-allow-origin"), "*", "/hit CORS *");
  const gif = Buffer.from(await r1.arrayBuffer());
  assert.strictEqual(gif.length, 42, "/hit returns the 42-byte 1x1 gif");
  assert.strictEqual(gif.slice(0, 6).toString("latin1"), "GIF89a", "/hit body is a gif");

  await hit("crewai-agents", "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36");
  await hit("mcp-clients", "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)");
  await rawHit("unknown", ""); // no user-agent
  await hit("index", "curl/8.18.0");

  // write-time classification landed in the log
  const lines = fs.readFileSync(hitLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.strictEqual(lines.length, 7, "2 legacy + 5 new rows");
  assert.strictEqual(lines[2].class, "human", "new human row stored class=human");
  assert.strictEqual(lines[2].kind, "browser", "new human row stored kind=browser");
  assert.strictEqual(lines[2].label, "Chrome", "new human row stored label=Chrome");
  assert.strictEqual(lines[3].class, "bot", "new headless row stored class=bot");
  assert.strictEqual(lines[3].kind, "headless", "new headless row stored kind=headless");
  assert.strictEqual(lines[4].kind, "ai-crawler", "new ClaudeBot row stored kind=ai-crawler");
  assert.strictEqual(lines[5].class, "unknown", "empty UA stored class=unknown");
  assert.strictEqual(lines[6].kind, "cli", "curl stored kind=cli");

  const d = await json("/hits.json");
  assert.strictEqual(d.ok, true, "hits.json ok");
  assert.strictEqual(d.total, 7, "hits.json total");
  assert.deepStrictEqual(d.by_class, { human: 1, bot: 5, unknown: 1 }, "by_class split");
  assert.strictEqual(d.human_total, 1, "human_total");
  assert.strictEqual(d.bot_total, 5, "bot_total");
  assert.strictEqual(d.unknown_total, 1, "unknown_total");
  assert.strictEqual(d.by_kind.browser, 1, "by_kind.browser stays 1 (bot kinds never human)");
  assert.strictEqual(d.by_kind.headless, 2, "by_kind.headless = 2 (1 legacy + 1 new)");
  assert.strictEqual(d.by_kind["ai-crawler"], 2, "by_kind.ai-crawler = 2 (1 legacy + 1 new)");
  assert.strictEqual(d.by_kind.cli, 1, "by_kind.cli = 1");
  assert.strictEqual(d.by_kind.empty, 1, "by_kind.empty = 1");
  assert.strictEqual(d.by_src["crewai-agents"], 2, "by_src.crewai-agents = 2");
  assert.deepStrictEqual(d.by_src_class["crewai-agents"], { human: 1, bot: 1, unknown: 0 }, "by_src_class splits human vs bot per page");
  assert.deepStrictEqual(d.by_src_class["mcp-clients"], { human: 0, bot: 2, unknown: 0 }, "by_src_class.mcp-clients all bot");
  assert.strictEqual(d.last.length, 7, "last returns all 7 rows (<=20)");
  assert.strictEqual(d.last[0].ua, "curl/8.18.0", "last is newest-first");
  assert.strictEqual(d.last[0].kind, "cli", "last rows carry classification");
  const legacyClaude = d.last.find((r) => r.ts === "2026-12-29T05:58:59.719Z");
  assert.strictEqual(legacyClaude.class, "bot", "legacy row (no stored class) classified at read time");
  assert.strictEqual(legacyClaude.class_stored, undefined, "legacy row has no class_stored");
  assert(/UA-derived/.test(d.note), "hits.json carries the UA-derived truth note");

  // stored class != read-time class -> read-time wins, stored kept in class_stored
  fs.appendFileSync(hitLog, JSON.stringify({ ts: "2026-12-31T00:00:00.000Z", src: "spoof", ref: "", ua: "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)", class: "human", kind: "browser", label: "Chrome" }) + "\n");
  const d2 = await json("/hits.json");
  const spoof = d2.last[0];
  assert.strictEqual(spoof.class, "bot", "read-time classification overrides a wrong stored class");
  assert.strictEqual(spoof.class_stored, "human", "stored class preserved in class_stored");
  assert.strictEqual(d2.by_class.human, 1, "spoofed human row is not counted as human");

  // summarizeHits tolerates empty/missing rows
  const empty = summarizeHits([]);
  assert.strictEqual(empty.total, 0, "empty rows -> total 0");
  assert.deepStrictEqual(empty.by_class, { human: 0, bot: 0, unknown: 0 }, "empty rows -> zero counts (honest zeros)");

  fs.rmSync(dir, { recursive: true, force: true });
  srv.close();
  console.log("ALL HIT BEACON UA CLASSIFICATION CHECKS PASS");
  process.exit(0);
})().catch((e) => { console.error("SIM FAIL:", e.stack || e.message); process.exit(1); });
