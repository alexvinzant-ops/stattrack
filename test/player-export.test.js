'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const script = path.join(__dirname, '..', 'scripts', 'player-export.js');
const roster = path.join(__dirname, 'fixtures', 'players.csv');
const events = path.join(__dirname, 'fixtures', 'quarter-game-events.csv');
const run = (...args) => JSON.parse(execFileSync(process.execPath, [script, ...args], { encoding: 'utf8' }));

test('roster-only export maps exact IDs and preserves source names and jersey text', () => {
  assert.deepEqual(run(roster), {
    players: {
      p1: { id: 'p1', name: 'Example, Pat', jersey: '04' },
      p2: { id: 'p2', name: 'Example Jo', jersey: null },
    },
  });
});

test('game feed preserves official event IDs, source order and signed corrections', () => {
  const { players, gameId, feed } = run(roster, events, 'G1');
  assert.equal(gameId, 'G1');
  assert.equal(feed.length, 57);
  const byId = Object.fromEntries(feed.map(row => [row.eventId, row]));
  assert.deepEqual(feed.slice(0, 4).map(row => row.eventId), ['e01', 'e02', 'e03', 'e04']);
  assert.deepEqual(byId.e03, {
    eventId: 'e03', playerId: players.p1.id, name: 'Example, Pat', jersey: '04',
    stat: 'FG2M', delta: 1, time: '2026-12-12T18:01:00.000Z', period: 1,
  });
  assert.equal(byId.e05.jersey, null);
  assert.equal(byId.e09.name, null);
  assert.equal(byId.e09.jersey, '23');
  assert.equal(byId.e11.playerId, null);
  assert.equal(byId.e50.jersey, null);
  assert.equal(byId.e28.delta, -1);
  assert.equal(byId.e30, undefined); // Personal book.
  assert.equal(byId.e59, undefined); // Other game.
});

test('feed without a roster retains source IDs and leaves unknown identities null', () => {
  const { players, feed } = run('-', events, 'G2');
  assert.deepEqual(players, {});
  assert.equal(feed[0].playerId, 'p1');
  assert.equal(feed[0].name, null);
  assert.equal(feed[0].jersey, null);
});

test('feed reports an unknown game as an error without emitting JSON', () => {
  const result = spawnSync(process.execPath, [script, roster, events, 'unknown'], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /No events for game unknown/);
});
