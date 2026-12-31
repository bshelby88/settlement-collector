// event-window.js — retention for the collector's in-memory event list.
//
// The collector computes /ledger.json, /stats, /receipts, /stats/classify and the
// delivery-binding backfill from its in-memory `events` array. Challenge events are
// the high-volume kind (99% of the log); settled/delivery/failed events are rare.
// Capping the whole array at 20,000 events silently evicted old settled events and
// understated the ledger (Q-20261231090650, Q-20261216182925, Audit D 2026-12-31).
//
// Rule:
//   - challenge events: keep only the newest `maxChallenges` (default 20000)
//   - every other event (settled, settled-unverified, delivery, failed, retry,
//     anything future): NEVER evicted by challenge volume
"use strict";

const DEFAULT_MAX_CHALLENGES = 20000;

function isChallenge(ev) {
  return Boolean(ev) && ev.event === "challenge";
}

function countChallenges(list) {
  let n = 0;
  for (const e of list) if (isChallenge(e)) n++;
  return n;
}

// Keep the newest `maxChallenges` challenge events plus every non-challenge event,
// preserving the original order.
function trimEvents(list, maxChallenges = DEFAULT_MAX_CHALLENGES) {
  const excess = countChallenges(list) - maxChallenges;
  if (excess <= 0) return list;
  let skip = excess;
  const out = [];
  for (const e of list) {
    if (isChallenge(e) && skip > 0) { skip--; continue; }
    out.push(e);
  }
  return out;
}

// Parse a whole events.jsonl string with the same retention rule.
// Non-challenge lines are always parsed; only the newest `maxChallenges`
// challenge lines are parsed (older challenge lines are skipped without JSON.parse).
function parseEventLog(text, maxChallenges = DEFAULT_MAX_CHALLENGES) {
  const lines = String(text || "").split("\n").filter(Boolean);
  let challengeTotal = 0;
  for (const l of lines) if (l.indexOf('"event":"challenge"') !== -1) challengeTotal++;
  let skipChallenges = Math.max(0, challengeTotal - maxChallenges);
  const out = [];
  for (const l of lines) {
    if (l.indexOf('"event":"challenge"') !== -1) {
      if (skipChallenges > 0) { skipChallenges--; continue; }
    }
    try { out.push(JSON.parse(l)); } catch (e) { /* skip corrupt line */ }
  }
  return out;
}

module.exports = { DEFAULT_MAX_CHALLENGES, isChallenge, countChallenges, trimEvents, parseEventLog };
