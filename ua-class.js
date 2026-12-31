// ua-class.js — user-agent classification for the /hit page beacon (IDEA-P3, beacon v0).
//
// The directory pages already carry a 1x1 beacon (<img src=".../hit?src=...">)
// and settlement-collector /hit stores ts/src/ref/ua. A raw UA string is not a
// usable funnel number: TEN-PLANS Plan 3 ("beacon attribution before another
// dollar of outreach") requires every surface to split HUMAN pageviews from
// BOT hits so "challenges" and "human reads" can never be conflated again.
//
// This module is pure (no I/O) so both the live collector and the unit tests
// use the exact same classification:
//   classifyUserAgent(ua) -> { class, kind, label }
//     class: "human" | "bot" | "unknown"
//   summarizeHits(rows)   -> aggregates (by_class, by_kind, by_src, by_src_class, last)
//   normalizeHitRow(row)  -> row with class/kind/label computed (read-time safe
//                              for legacy rows that stored only `ua`)
//
// TRUTH note: class="human" means "a browser-engine UA with no automation
// markers". UA strings are spoofable; "human" is a UA-derived bucket, not proof
// of a person. "unknown" is used for empty or unrecognized UAs so neither the
// human nor the bot count is inflated.
"use strict";

// Ordered rules: first match wins. Specific families before the generic bot rule.
const BOT_RULES = [
  {
    kind: "headless",
    label: "headless-browser",
    re: /headlesschrome|\bheadless\b|phantomjs|puppeteer|playwright|selenium|electron\//i,
  },
  {
    kind: "ai-crawler",
    label: "ai-crawler",
    re: /\bgptbot\b|\boai-searchbot\b|\bchatgpt-user\b|\bchatgpt\b|\bclaudebot\b|\bclaude-user\b|\bclaude-searchbot\b|\banthropic-ai\b|\bperplexitybot\b|\bperplexity-user\b|\bccbot\b|\bcohere-ai\b|\bmeta-externalagent\b|\bmeta-externalfetcher\b|\bmeta-webindexer\b|\bapplebot-extended\b|\bgoogle-extended\b|\bbytespider\b|\bdiffbot\b|\byoubot\b|\bmistralai-user\b|\bduckassistbot\b|\bai2bot\b|\bimagesiftbot\b|\bomgilibot\b|\bomgili\b|\btimpibot\b|\bvelenpublicwebcrawler\b|\bwebzio-extended\b|\bpiplbot\b|\bkagibot\b|\bpangu?bot\b/i,
  },
  {
    kind: "search-crawler",
    label: "search-crawler",
    re: /\bgooglebot\b|\bgoogle-inspectiontool\b|\bstorebot-google\b|\bgoogleother\b|\bbingbot\b|\bmsnbot\b|\bduckduckbot\b|\bduckduckgo-favicons-bot\b|\byandexbot\b|\byandeximages\b|\bby?aiduspider\b|\bsogou\b|\bexabot\b|\bslurp\b|\bdotbot\b|\bmojeekbot\b|\bqwantify\b|\bseznambot\b|\bcoc?cocbot\b|\bia_archiver\b|\barchive\.org_bot\b|\bahrefsbot\b|\bsemrushbot\b|\bmj12bot\b|\bblexbot\b|\bmegaindex\b|\bamazonbot\b|\bpetalbot\b|\bapplebot\b/i,
  },
  {
    kind: "social-preview",
    label: "link-preview",
    re: /\bfacebookexternalhit\b|\bfacebot\b|\btwitterbot\b|\blinkedinbot\b|\bslackbot\b|\bdiscordbot\b|\btelegrambot\b|\bwhatsapp\b|\bpinterestbot?\b|\bredditbot\b|\bembedly\b|\biframely\b|\bskypeuripreview\b|\bvkshare\b|\bbitlybot\b/i,
  },
  {
    kind: "monitoring",
    label: "monitoring",
    re: /\buptimerobot\b|\bpingdom\b|\bstatuscake\b|\bbetteruptime\b|\bsite24x7\b|\bdatadog\b|\bnewrelic\b|\bcheck_http\b|\bnagios\b|\bmonit\b|\buptime-kuma\b|\bhealthcheck\b|\bprometheus\b|\bblackbox\b|\bzabbix\b|\bfreshping\b|\bcheckly\b|\bgtmetrix\b|\bpagespeed\b|\blighthouse\b|\bhexometer\b|\bfly-io\b/i,
  },
  {
    kind: "cli",
    label: "cli-http-client",
    re: /^curl\/|\bcurl\/|^wget\/|\bwget\/|\bhttpie\/|\bpowershell\b|\bwinhttp\b|\baria2\b/i,
  },
  {
    kind: "http-library",
    label: "http-library",
    re: /\bpython-requests\b|\bpython-urllib\b|\bpython-httpx\b|\bhttpx\b|\baiohttp\b|\bgo-http-client\b|\bnode-fetch\b|\baxios\b|\bundici\b|^node(\/|$)|\bdeno\/|\bbun\/|\bjava\/|\bokhttp\b|\bapache-httpclient\b|\blibwww-perl\b|\bphp\/|\bguzzlehttp\b|\bfaraday\b|\breqwest\b|\bureq\b|^got\/|\bpostmanruntime\b|\binsomnia\b|\bdart\b|\bdio\/|\bhttpclient\b/i,
  },
];

// Generic bot markers. "CUBOT" (a phone brand) is not a bot, so the generic word
// rule is case-insensitive only with non-letter boundaries, and the CamelCase
// "*Bot" rule stays case-sensitive ("SomeBot/1.0" yes, "CUBOT X30" no).
const GENERIC_BOT_RE = /(?:^|[^A-Za-z])(?:bot|crawler|spider|scraper|fetcher)(?:[^A-Za-z]|$)/i;
const CAMEL_BOT_RE = /[a-z]Bot(?:[\/\s;),]|$)|bot\/\d/;

// Browser signatures, in precedence order (Edge/Opera before Chrome; Chrome
// before Safari because Chrome's UA also carries "Safari/537.36").
const BROWSER_RULES = [
  { label: "Edge", re: /\bEdg(?:A|iOS)?\/|\bEdge\// },
  { label: "Opera", re: /\bOPR\/|\bOpera\b/ },
  { label: "Samsung Internet", re: /\bSamsungBrowser\// },
  { label: "Vivaldi", re: /\bVivaldi\// },
  { label: "Yandex Browser", re: /\bYaBrowser\// },
  { label: "UC Browser", re: /\bUCBrowser\// },
  { label: "Mi Browser", re: /\bMiuiBrowser\// },
  { label: "Firefox", re: /\bFirefox\/|\bFxiOS\// },
  { label: "Chrome", re: /\bChrome\/|\bCriOS\// },
  { label: "Safari", re: /\bVersion\/[\d.]+\b.*\bSafari\/|\bSafari\// },
  { label: "WebKit WebView", re: /\bAppleWebKit\// },
];

function classifyUserAgent(ua) {
  const s = String(ua == null ? "" : ua).trim();
  if (!s) return { class: "unknown", kind: "empty", label: "no-user-agent" };

  for (const rule of BOT_RULES) {
    if (rule.re.test(s)) return { class: "bot", kind: rule.kind, label: rule.label };
  }
  if (GENERIC_BOT_RE.test(s) || CAMEL_BOT_RE.test(s)) return { class: "bot", kind: "generic-bot", label: "generic-bot" };

  if (/Mozilla\/5\.0/.test(s)) {
    for (const rule of BROWSER_RULES) {
      if (rule.re.test(s)) return { class: "human", kind: "browser", label: rule.label };
    }
  }
  return { class: "unknown", kind: "other", label: "unrecognized" };
}

function normalizeHitRow(row) {
  const r = row && typeof row === "object" ? row : {};
  const cls = classifyUserAgent(r.ua);
  const out = Object.assign({}, r, { class: cls.class, kind: cls.kind, label: cls.label });
  // Keep the stored write-time class when it disagrees with the read-time
  // classification (e.g. rules improved since the row was written) — same
  // pattern as storefront classification_stored.
  if (r.class) out.class_stored = r.class;
  return out;
}

function summarizeHits(rows) {
  const norm = (Array.isArray(rows) ? rows : []).map(normalizeHitRow);
  const by_class = { human: 0, bot: 0, unknown: 0 };
  const by_kind = {};
  const by_src = {};
  const by_src_class = {};
  for (const r of norm) {
    by_class[r.class] = (by_class[r.class] || 0) + 1;
    by_kind[r.kind] = (by_kind[r.kind] || 0) + 1;
    by_src[r.src] = (by_src[r.src] || 0) + 1;
    const sc = (by_src_class[r.src] ||= { human: 0, bot: 0, unknown: 0 });
    sc[r.class] = (sc[r.class] || 0) + 1;
  }
  return {
    total: norm.length,
    by_class,
    human_total: by_class.human,
    bot_total: by_class.bot,
    unknown_total: by_class.unknown,
    by_kind,
    by_src,
    by_src_class,
    last: norm.slice(-20).reverse(),
    note: "class is UA-derived: human = browser-engine UA with no automation markers; bot = known crawler/automation/headless/CLI UA; unknown = empty or unrecognized UA. UA can be spoofed - human is not proof of a person.",
  };
}

module.exports = { classifyUserAgent, normalizeHitRow, summarizeHits };
