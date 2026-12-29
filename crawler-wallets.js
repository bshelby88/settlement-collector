// crawler-wallets.js — the crawler / dust-scanner payer registry.
//
// Q-20261216182922 (2026-12-16): breadth-class payers (many tiny outbound USDC
// transfers to many recipients) were still counted as external revenue in
// settlement-collector. Known crawlers live in crawler-wallets.json (lowercase)
// and may also be supplied as a comma-separated CRAWLER_WALLETS env var.
// Classification happens in payer-class.js; this module only loads/normalizes
// the list so every surface (ledger, receipts, storefront) uses the same set.
"use strict";

const fs = require("fs");
const path = require("path");

const CRAWLER_WALLETS_FILE = path.join(__dirname, "crawler-wallets.json");
const ADDR_RE = /^0x[0-9a-f]{40}$/;

function normalizeAddress(w) {
  return String(w || "").trim().toLowerCase();
}

function loadCrawlerWallets({ file = CRAWLER_WALLETS_FILE, env = process.env.CRAWLER_WALLETS } = {}) {
  const out = new Set();
  try {
    if (file && fs.existsSync(file)) {
      const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
      const list = Array.isArray(cfg)
        ? cfg
        : (Array.isArray(cfg.crawler_wallets) ? cfg.crawler_wallets : []);
      for (const row of list) {
        const a = normalizeAddress(typeof row === "string" ? row : (row && row.address));
        if (ADDR_RE.test(a)) out.add(a);
      }
    }
  } catch (e) {
    console.error("crawler-wallets.json load failed:", e.message);
  }
  for (const raw of String(env || "").split(",")) {
    const a = normalizeAddress(raw);
    if (ADDR_RE.test(a)) out.add(a);
  }
  return [...out];
}

module.exports = { CRAWLER_WALLETS_FILE, ADDR_RE, normalizeAddress, loadCrawlerWallets };
