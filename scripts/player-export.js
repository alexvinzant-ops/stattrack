#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const { parseCsv, parseEventsCsv } = require('./quarter-export');

const cell = value => value?.trim() || null;

function parsePlayers(text) {
  const [header = [], ...rows] = parseCsv(text);
  const columns = header.map(h => h.trim());
  const idCol = columns.indexOf('ID');
  const nameCol = columns.indexOf('Name');
  const jerseyCol = columns.indexOf('Number');
  if (idCol < 0 || nameCol < 0) throw new Error('Players CSV must contain ID and Name columns');

  const players = Object.create(null);
  for (const row of rows) {
    const id = cell(row[idCol]);
    if (!id) continue;
    if (Object.hasOwn(players, id)) throw new Error('Duplicate player ID: ' + id);
    players[id] = { id, name: cell(row[nameCol]), jersey: cell(row[jerseyCol]) };
  }
  return players;
}

function gameFeed(text, gameId, players) {
  const feed = [];
  let found = false;
  for (const [id, game, pid, stat, delta, time, , book, period] of parseEventsCsv(text, { requirePeriod: false })) {
    if (cell(game) !== gameId) continue;
    found = true;
    if (cell(book)) continue;

    const playerId = cell(pid);
    const player = playerId === null ? null : players[playerId];
    const opponentJersey = /^opp:(\d{1,3})$/.exec(playerId ?? '');
    const change = cell(delta) === null ? NaN : Number(delta);
    const quarter = Number(period);
    feed.push({
      eventId: cell(id),
      playerId,
      name: player?.name ?? null,
      jersey: player?.jersey ?? opponentJersey?.[1] ?? null,
      stat: cell(stat),
      delta: Number.isFinite(change) ? change : null,
      time: cell(time),
      period: Number.isInteger(quarter) && quarter > 0 ? quarter : null,
    });
  }
  if (!found) throw new Error('No events for game ' + gameId);
  return feed;
}

function main(args) {
  const [playersFile, eventsFile, gameId] = args;
  if ((args.length !== 1 && args.length !== 3) || (playersFile === '-' && !eventsFile)) {
    process.stderr.write('Usage: node scripts/player-export.js <Players.csv>\n' +
      '   or: node scripts/player-export.js <Players.csv|-> <Events.csv> <gameId>\n');
    return 2;
  }
  try {
    const players = playersFile === '-' ? Object.create(null) : parsePlayers(fs.readFileSync(playersFile, 'utf8'));
    const result = { players };
    if (eventsFile) {
      result.gameId = gameId;
      result.feed = gameFeed(fs.readFileSync(eventsFile, 'utf8'), gameId, players);
    }
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    return 0;
  } catch (e) {
    process.stderr.write('Error: ' + e.message + '\n');
    return 1;
  }
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
