// hit-beacon.js — page-hit beacon (GET /hit) + aggregate (GET /hits.json) (ARC-48, IDEA-P3).
//
// v0 (IDEA-P3): every hit is classified (human vs bot, plus bot family) with
// ua-class.js at WRITE time and again at READ time (legacy rows that stored only
// `ua` are classified retroactively). /hits.json keeps its original fields
// (ok, total, by_src, last) and adds by_class / human_total / bot_total /
// unknown_total / by_kind / by_src_class so a human pageview is never
// conflated with a crawler hit again.
"use strict";

const fs = require("fs");
const path = require("path");
const { classifyUserAgent, summarizeHits } = require("./ua-class");

const GIF_1X1 = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
const DEFAULT_HIT_LOG = path.join("/data", "hit-log.jsonl");

function readHits(file) {
  if (!file || !fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => { try { return JSON.parse(l); } catch (_e) { return null; } })
    .filter(Boolean);
}

function wireHitBeacon(app, { hitLogPath = DEFAULT_HIT_LOG } = {}) {
  const HIT_LOG = hitLogPath;

  app.get("/hit", (req, res) => {
    try {
      const ua = String(req.get("user-agent") || "").slice(0, 200);
      const cls = classifyUserAgent(ua);
      const row = {
        ts: new Date().toISOString(),
        src: String(req.query.src || "unknown").slice(0, 80),
        ref: String(req.get("referer") || "").slice(0, 300),
        ua,
        class: cls.class,
        kind: cls.kind,
        label: cls.label,
      };
      fs.appendFileSync(HIT_LOG, JSON.stringify(row) + "\n");
    } catch (_e) { /* never fail the beacon */ }
    res.set("Cache-Control", "no-store, max-age=0");
    res.set("Access-Control-Allow-Origin", "*");
    res.type("gif").send(GIF_1X1);
  });

  app.get("/hits.json", (_req, res) => {
    try {
      const rows = readHits(HIT_LOG);
      res.json(Object.assign({ ok: true }, summarizeHits(rows)));
    } catch (e) { res.status(500).json({ ok: false, error: String(e) }); }
  });
}

module.exports = { wireHitBeacon, readHits, DEFAULT_HIT_LOG };
