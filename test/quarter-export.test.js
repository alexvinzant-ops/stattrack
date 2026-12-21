'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { parseEventsCsv, quarterSplits, toCsv } = require('../scripts/quarter-export');
const { createGas } = require('../dev/gas-mock');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'quarter-export.js');
const FIXTURE = path.join(__dirname, 'fixtures', 'quarter-game-events.csv');
const rows = parseEventsCsv(fs.readFileSync(FIXTURE, 'utf8'));
const KEYS = ['PTS', 'REB', 'AST', 'TO'];

// Hand-counted from the fixture (parent-book row, undo, markers, GP, STL, PF and game G2 excluded).
const EXPECTED = {
  periods: {
    Q1: { us: { PTS: 5, REB: 1, AST: 1, TO: 1 }, opp: { PTS: 4, REB: 0, AST: 0, TO: 1 } },
    Q2: { us: { PTS: 2, REB: 2, AST: 0, TO: 0 }, opp: { PTS: 3, REB: 1, AST: 1, TO: 0 } },
    Q3: { us: { PTS: 4, REB: 0, AST: 1, TO: 2 }, opp: { PTS: 3, REB: 1, AST: 0, TO: 0 } },
    Q4: { us: { PTS: 3, REB: 1, AST: 0, TO: 0 }, opp: { PTS: 2, REB: 0, AST: 1, TO: 1 } },
    OT: { us: { PTS: 3, REB: 1, AST: 0, TO: 0 }, opp: { PTS: 1, REB: 0, AST: 0, TO: 0 } },
  },
  final: { us: { PTS: 17, REB: 5, AST: 2, TO: 3 }, opp: { PTS: 13, REB: 2, AST: 2, TO: 2 } },
};

test('fixture: per-quarter head-to-head lines match the hand count', () => {
  const r = quarterSplits(rows, 'G1');
  assert.deepEqual(r.periods.map(p => p.label), ['Q1', 'Q2', 'Q3', 'Q4', 'OT']);
  r.periods.forEach(p => assert.deepEqual({ us: p.us, opp: p.opp }, EXPECTED.periods[p.label], p.label));
  assert.deepEqual(r.final, EXPECTED.final);
  assert.equal(r.complete, true);
  assert.deepEqual(r.oppTracked, { PTS: true, REB: true, AST: true, TO: true });
});

test('fixture: quarter splits sum to the final box score for both teams and every stat', () => {
  const r = quarterSplits(rows, 'G1');
  for (const team of ['us', 'opp']) {
    for (const k of KEYS) {
      const sum = r.periods.reduce((s, p) => s + p[team][k], 0);
      assert.equal(sum, r.final[team][k], `${team} ${k}`);
    }
  }
});

test('plays without a quarter are reported as unassigned, never spread or guessed', () => {
  const extra = rows.concat([
    ['x1', 'G1', 'p1', 'FG3M', '1', '', '', '', ''],
    ['x2', 'G1', 'opp:4', 'REB', '1', '', '', '', 'abc'],
  ]);
  const r = quarterSplits(extra, 'G1');
  assert.equal(r.complete, false);
  assert.deepEqual(r.unassigned, { us: { PTS: 3, REB: 0, AST: 0, TO: 0 }, opp: { PTS: 0, REB: 1, AST: 0, TO: 0 } });
  r.periods.forEach(p => assert.deepEqual({ us: p.us, opp: p.opp }, EXPECTED.periods[p.label], p.label));
  assert.equal(r.final.us.PTS, EXPECTED.final.us.PTS + 3);
  for (const team of ['us', 'opp']) for (const k of KEYS) {
    assert.equal(r.periods.reduce((s, p) => s + p[team][k], 0) + r.unassigned[team][k], r.final[team][k]);
  }
  assert.match(toCsv(r), /^,UNASSIGNED,us,3,0,0,0$/m);
});

test('opponent stats the scorer never tracked are flagged instead of shown as a real 0', () => {
  const r = quarterSplits(rows, 'G2');
  assert.deepEqual(r.oppTracked, { PTS: false, REB: true, AST: false, TO: false });
  assert.equal(r.final.us.PTS, 3);
});

test('unknown game and missing Period column are clear errors', () => {
  assert.throws(() => quarterSplits(rows, 'NOPE'), /No events for game NOPE/);
  assert.throws(() => parseEventsCsv('ID,Game ID,Player ID,Stat,Delta,Time,Entered By,Book\n'), /no "Period" column/);
});

test('CLI prints JSON by default and CSV with --csv', () => {
  const json = JSON.parse(execFileSync(process.execPath, [SCRIPT, FIXTURE, 'G1'], { encoding: 'utf8' }));
  assert.deepEqual(json.final, EXPECTED.final);
  const csv = execFileSync(process.execPath, [SCRIPT, FIXTURE, 'G1', '--csv'], { encoding: 'utf8' }).trim().split('\n');
  assert.equal(csv[0], 'period,label,team,PTS,REB,AST,TO');
  assert.equal(csv[1], '1,Q1,us,5,1,1,1');
  assert.equal(csv[2], '1,Q1,opp,4,0,0,1');
  assert.equal(csv[csv.length - 2], ',FINAL,us,17,5,2,3');
  assert.equal(csv[csv.length - 1], ',FINAL,opp,13,2,2,2');
  const bad = spawnSync(process.execPath, [SCRIPT, FIXTURE, 'NOPE'], { encoding: 'utf8' });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /No events for game NOPE/);
});

test('cross-check: the app itself (mocked) reports the same quarter scores and final box', () => {
  const gas = createGas();
  gas.context.setup();
  const pin = gas.sheets.Settings.data.find(r => r[0] === 'Coach PIN')[1];
  const coach = (action, data) => gas.api({ pin, action, data });
  const gameId = coach('saveGame', { date: '2026-12-12', opponent: 'Valley', location: 'home' }).games[0].id;
  rows.filter(r => r[1] === 'G1').forEach(r => gas.sheets.Events.data.push(r.map((v, i) => (i === 1 ? gameId : v))));

  const appGame = coach('game', { gameId });
  const mine = quarterSplits(gas.sheets.Events.data.slice(1), gameId);
  mine.periods.forEach(p => {
    assert.equal(appGame.periods[p.period].us, p.us.PTS, p.label + ' us');
    assert.equal(appGame.periods[p.period].opp, p.opp.PTS, p.label + ' opp');
  });
  const box = appGame.box, n = (l, s) => Number(l[s]) || 0;
  const app = { us: { PTS: 0, REB: 0, AST: 0, TO: 0 }, opp: { PTS: 0, REB: 0, AST: 0, TO: 0 } };
  Object.keys(box).forEach(k => {
    const l = box[k], t = k === '_team' || /^opp:/.test(k) ? app.opp : app.us;
    t.PTS += 2 * n(l, 'FG2M') + 3 * n(l, 'FG3M') + n(l, 'FTM') + n(l, 'OPP');
    t.REB += n(l, 'REB') + n(l, 'OREB') + n(l, 'DREB');
    t.AST += n(l, 'AST');
    t.TO += n(l, 'TO');
  });
  assert.deepEqual(app, EXPECTED.final);
  assert.deepEqual(mine.final, EXPECTED.final);
});
