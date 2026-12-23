#!/usr/bin/env node
'use strict';
/**
 * Per-quarter head-to-head export (PTS / REB / AST / TO, both teams) for film-kit quarter cards.
 *
 * READ-ONLY: works on a CSV download of the Sheet's "Events" tab. It never talks to Google,
 * never writes to the Sheet, and never touches the Apps Script project.
 *
 * Counting rules mirror apps-script/Code.gs (periods_ / gameTotals_ / statLine_):
 *   - only official stats: rows for the game with a blank "Book" column
 *   - opponent: Player ID "opp:<jersey>" / "opp:team", or Stat "OPP" (opponent points, team-level)
 *   - PTS = 2*FG2M + 3*FG3M + FTM (+ OPP for the opponent); REB = REB + OREB + DREB
 *   - Delta is signed, so undone taps (-1) cancel out exactly as in the app
 * Nothing is estimated. Rows without a usable quarter go to "unassigned" (and complete=false);
 * they are never spread across quarters.
 *
 * Usage: node scripts/quarter-export.js <events.csv> <gameId> [--csv]
 */
const fs = require('fs');

const COLS = ['ID', 'Game ID', 'Player ID', 'Stat', 'Delta', 'Time', 'Entered By', 'Book', 'Period'];
const OPP_ID = /^opp:(\d{1,3}|team)$/;
const KEYS = ['PTS', 'REB', 'AST', 'TO'];
// Stat -> [card key, multiplier]
const MAP = {
  FG2M: ['PTS', 2], FG3M: ['PTS', 3], FTM: ['PTS', 1], OPP: ['PTS', 1],
  REB: ['REB', 1], OREB: ['REB', 1], DREB: ['REB', 1], AST: ['AST', 1], TO: ['TO', 1],
};

/** Parse CSV text (RFC 4180 quoting) into rows of strings. */
function parseCsv(text) {
  const rows = [];
  let row = [], field = '', quoted = false;
  const s = String(text).replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter(r => r.some(v => v !== ''));
}

/** Parse an Events-tab CSV into row arrays in COLS order (columns located by header name). */
function parseEventsCsv(text, { requirePeriod = true } = {}) {
  const rows = parseCsv(text);
  if (!rows.length) return [];
  const head = rows[0].map(h => h.trim());
  const idx = COLS.map(c => head.indexOf(c));
  const missing = COLS.filter((c, i) => idx[i] < 0 && c !== 'Period');
  if (missing.length) throw new Error('Events CSV is missing column(s): ' + missing.join(', '));
  if (requirePeriod && idx[8] < 0) throw new Error('Events CSV has no "Period" column: quarters were not tracked, so no quarter split is possible.');
  return rows.slice(1).map(r => idx.map(i => (i < 0 ? '' : r[i] == null ? '' : r[i])));
}

const zero = () => ({ PTS: 0, REB: 0, AST: 0, TO: 0 });
const side = () => ({ us: zero(), opp: zero() });
const label = p => (p <= 4 ? 'Q' + p : 'OT' + (p - 4 > 1 ? p - 4 : ''));

/**
 * Split one game's official stats by quarter.
 * events: row arrays in COLS order (as returned by parseEventsCsv, or Sheet values).
 */
function quarterSplits(events, gameId) {
  const id = String(gameId);
  const byP = {}, final = side(), unassigned = side();
  const oppTracked = { PTS: false, REB: false, AST: false, TO: false };
  let found = false;
  events.forEach(r => {
    if (String(r[1]).trim() !== id) return;
    found = true;
    if (String(r[7] == null ? '' : r[7]).trim()) return; // a parent's personal book, not official stats
    const stat = String(r[3]).trim(), pid = String(r[2]).trim();
    const m = MAP[stat];
    if (!m) return;
    const team = stat === 'OPP' || OPP_ID.test(pid) ? 'opp' : 'us';
    const v = m[1] * (Number(r[4]) || 0);
    if (team === 'opp') oppTracked[m[0]] = true;
    final[team][m[0]] += v;
    const raw = String(r[8] == null ? '' : r[8]).trim();
    const p = raw === '' ? NaN : Number(raw);
    const bucket = Number.isInteger(p) && p >= 1 ? (byP[p] || (byP[p] = side())) : unassigned;
    bucket[team][m[0]] += v;
  });
  if (!found) throw new Error('No events for game ' + id);
  const periods = Object.keys(byP).map(Number).sort((a, b) => a - b)
    .map(p => ({ period: p, label: label(p), us: byP[p].us, opp: byP[p].opp }));
  const complete = KEYS.every(k => unassigned.us[k] === 0 && unassigned.opp[k] === 0);
  return { gameId: id, source: 'Stat Track Events (official stats)', periods, final, unassigned, complete, oppTracked };
}

/** Flat CSV: period,label,team,PTS,REB,AST,TO (quarters, then unassigned if any, then final). */
function toCsv(result) {
  const out = ['period,label,team,' + KEYS.join(',')];
  const add = (period, lab, s) => ['us', 'opp'].forEach(t => out.push([period, lab, t].concat(KEYS.map(k => s[t][k])).join(',')));
  result.periods.forEach(p => add(p.period, p.label, p));
  if (!result.complete) add('', 'UNASSIGNED', result.unassigned);
  add('', 'FINAL', result.final);
  return out.join('\n') + '\n';
}

function main(argv) {
  const args = argv.filter(a => a !== '--csv');
  if (args.length !== 2) {
    process.stderr.write('Usage: node scripts/quarter-export.js <events.csv> <gameId> [--csv]\n');
    return 2;
  }
  try {
    const result = quarterSplits(parseEventsCsv(fs.readFileSync(args[0], 'utf8')), args[1]);
    process.stdout.write(argv.includes('--csv') ? toCsv(result) : JSON.stringify(result, null, 2) + '\n');
    if (!result.complete) process.stderr.write('Warning: some plays have no quarter; see "unassigned". Quarter cards will not sum to the final score.\n');
    return 0;
  } catch (e) {
    process.stderr.write('Error: ' + e.message + '\n');
    return 1;
  }
}

module.exports = { parseCsv, parseEventsCsv, quarterSplits, toCsv, COLS };
if (require.main === module) process.exitCode = main(process.argv.slice(2));
