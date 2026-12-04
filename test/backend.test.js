'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createGas } = require('../dev/gas-mock');

function setup() {
  const gas = createGas();
  gas.context.setup();
  const settings = gas.sheets.Settings.data;
  const coachPin = settings.find(r => r[0] === 'Coach PIN')[1];
  const call = (pin, action, data) => gas.api({ pin, action, data });
  const coach = (action, data) => call(coachPin, action, data);
  return { gas, coachPin, call, coach };
}

let n = 0;
const ev = (playerId, stat, delta = 1, period) => ({ id: 'e' + (++n), playerId, stat, delta, time: new Date().toISOString(), ...(period ? { period } : {}) });

function seed(t) {
  let all = t.coach('addPlayers', { list: [{ number: '3', name: 'Ava Guard' }, { number: '23', name: 'Ben Center' }] });
  all = t.coach('saveParent', { name: 'Pat Parent' });
  all = t.coach('saveParent', { name: 'Sam Other' });
  const [pat, sam] = all.parents;
  all = t.coach('saveGame', { date: '2026-11-14', opponent: 'Valley', location: 'home', scorerId: pat.id });
  all = t.coach('saveGame', { date: '2026-11-21', opponent: 'Hills', location: 'away', scorerId: sam.id });
  const [g1, g2] = all.games;
  const [ava, ben] = all.players;
  return { pat, sam, g1, g2, ava, ben };
}

test('setup creates tabs and a 6-digit coach PIN', () => {
  const t = setup();
  for (const name of ['Settings', 'Players', 'Parents', 'Games', 'Events']) assert.ok(t.gas.sheets[name], name);
  assert.match(String(t.coachPin), /^[1-9]\d{5}$/);
  assert.equal(t.coach('me').role, 'coach');
});

test('wrong or missing PIN is rejected', () => {
  const t = setup();
  assert.throws(() => t.call('', 'me'), /AUTH/);
  assert.throws(() => t.call('000', 'me'), /AUTH/);
});

test('parents get a PIN, can sign in, and are not allowed coach actions', () => {
  const t = setup();
  const { pat } = seed(t);
  assert.match(pat.pin, /^[1-9]\d{3}$/);
  assert.deepEqual(t.call(pat.pin, 'me'), {
    role: 'scorer', id: pat.id, name: 'Pat Parent', teamName: 'My Team',
    perms: { trackAny: false, fixStats: true, viewStats: false, manage: false, viewOwn: false, viewLive: false, trackGroups: ['scoring', 'reb', 'ast', 'stl', 'blk', 'to', 'pf', 'opp'], viewGroups: ['scoring', 'reb', 'ast', 'stl', 'blk', 'to', 'pf'] },
    players: [],
  });
  assert.throws(() => t.call(pat.pin, 'all'), /Only the coach/);
  assert.throws(() => t.call(pat.pin, 'savePlayer', { name: 'X' }), /Only the coach/);
  assert.throws(() => t.call(pat.pin, 'writeReport', { sheets: {} }), /Only the coach/);
});

test('a parent only sees and records their own, non-final games', () => {
  const t = setup();
  const { pat, g1, g2, ava } = seed(t);
  const home = t.call(pat.pin, 'scorerHome');
  assert.deepEqual(home.games.map(g => g.id), [g1.id]);
  assert.equal(home.boxes, undefined);
  assert.ok(t.call(pat.pin, 'game', { gameId: g1.id }).game);
  assert.throws(() => t.call(pat.pin, 'game', { gameId: g2.id }), /isn't assigned/);
  assert.throws(() => t.call(pat.pin, 'record', { gameId: g2.id, events: [ev(ava.id, 'REB')] }), /isn't assigned/);

  t.call(pat.pin, 'setStatus', { gameId: g1.id, status: 'final' });
  assert.equal(t.call(pat.pin, 'scorerHome').games.length, 0);
  assert.throws(() => t.call(pat.pin, 'game', { gameId: g1.id }), /final/);
  assert.throws(() => t.call(pat.pin, 'record', { gameId: g1.id, events: [ev(ava.id, 'REB')] }), /final/);
  // Coach can still fix a final game.
  assert.equal(t.coach('record', { gameId: g1.id, events: [ev(ava.id, 'REB')] }).saved, 1);
});

test('recording builds the box score, and retries are not double counted', () => {
  const t = setup();
  const { pat, g1, ava, ben } = seed(t);
  const batch = [
    ev(ava.id, 'GP'), ev(ben.id, 'GP'),
    ev(ava.id, 'FG3M'), ev(ava.id, 'FG3A'),
    ev(ava.id, 'FG2A'),
    ev(ben.id, 'FG2M'), ev(ben.id, 'FG2A'),
    ev(ben.id, 'FTM'), ev(ben.id, 'FTA'), ev(ben.id, 'FTA'),
    ev(ben.id, 'REB'), ev(ava.id, 'AST'), ev(ava.id, 'TO'),
    ev('', 'OPP', 3),
  ];
  assert.equal(t.call(pat.pin, 'record', { gameId: g1.id, events: batch }).saved, batch.length);
  assert.equal(t.call(pat.pin, 'record', { gameId: g1.id, events: batch }).saved, 0, 'retry is idempotent');
  // Undo = negative delta.
  t.call(pat.pin, 'record', { gameId: g1.id, events: [ev(ava.id, 'TO', -1)] });

  const { box, game } = t.call(pat.pin, 'game', { gameId: g1.id });
  assert.equal(game.status, 'live', 'first play moves game to live');
  assert.deepEqual(box[ava.id], { GP: 1, FG3M: 1, FG3A: 1, FG2A: 1, AST: 1, TO: 0 });
  assert.deepEqual(box[ben.id], { GP: 1, FG2M: 1, FG2A: 1, FTM: 1, FTA: 2, REB: 1 });
  assert.deepEqual(box._team, { OPP: 3 });

  const all = t.coach('all');
  assert.equal(all.boxes[g1.id][ava.id].FG3M, 1);
  assert.ok(t.gas.sheets.Events.data.slice(1).every(r => r[6] === 'Pat Parent'), 'events record who entered them');
});

test('bad plays are rejected', () => {
  const t = setup();
  const { pat, g1, ava } = seed(t);
  assert.throws(() => t.call(pat.pin, 'record', { gameId: g1.id, events: [ev(ava.id, 'DUNK')] }), /Unknown stat/);
  assert.throws(() => t.call(pat.pin, 'record', { gameId: g1.id, events: [ev('nobody', 'REB')] }), /Unknown player/);
  assert.throws(() => t.call(pat.pin, 'record', { gameId: g1.id, events: [ev(ava.id, 'REB', 50)] }), /Bad stat/);
  assert.throws(() => t.call(pat.pin, 'record', { gameId: g1.id, events: [ev(ava.id, 'REB', 1.5)] }), /Bad stat/);
});

test('deleting a game removes its events; deleting a player with stats only deactivates', () => {
  const t = setup();
  const { g1, g2, ava, ben } = seed(t);
  t.coach('record', { gameId: g1.id, events: [ev(ava.id, 'REB')] });
  t.coach('record', { gameId: g2.id, events: [ev(ava.id, 'AST')] });
  let all = t.coach('deleteGame', { id: g1.id });
  assert.deepEqual(Object.keys(all.boxes), [g2.id]);
  assert.equal(all.games.length, 1);

  all = t.coach('deletePlayer', { id: ava.id });
  assert.equal(all.players.find(p => p.id === ava.id).active, false);
  all = t.coach('deletePlayer', { id: ben.id });
  assert.equal(all.players.find(p => p.id === ben.id), undefined);
});

test('removing a parent unassigns their games and their PIN stops working', () => {
  const t = setup();
  const { pat, g1 } = seed(t);
  const all = t.coach('deleteParent', { id: pat.id });
  assert.deepEqual(all.games.find(g => g.id === g1.id).scorerIds, []);
  assert.throws(() => t.call(pat.pin, 'me'), /AUTH/);
});

test('new PIN for a parent replaces the old one', () => {
  const t = setup();
  const { pat } = seed(t);
  const all = t.coach('saveParent', { id: pat.id, name: pat.name, newPin: true });
  const updated = all.parents.find(p => p.id === pat.id);
  assert.notEqual(updated.pin, pat.pin);
  assert.throws(() => t.call(pat.pin, 'me'), /AUTH/);
  assert.equal(t.call(updated.pin, 'me').role, 'scorer');
});

test('repeated wrong PINs lock out sign-in for a while', () => {
  const t = setup();
  for (let i = 0; i < 30; i++) assert.throws(() => t.call('1', 'me'), /didn't work/);
  assert.throws(() => t.coach('me'), /Too many/);
});

test('writeReport only writes the allowed report tabs', () => {
  const t = setup();
  t.coach('writeReport', { sheets: { 'Season Stats': [['Player', 'PTS'], ['Ava', 10]] } });
  assert.deepEqual(t.gas.sheets['Season Stats'].data, [['Player', 'PTS'], ['Ava', 10]]);
  assert.throws(() => t.coach('writeReport', { sheets: { Settings: [['x']] } }), /Unknown report/);
  // Formula-looking text is neutralized.
  t.coach('writeReport', { sheets: { 'Game Log': [['=IMPORTDATA("x")']] } });
  assert.equal(t.gas.sheets['Game Log'].data[0][0], 'IMPORTDATA("x")');
});

test('PIN typed into the sheet as a number still works', () => {
  const t = setup();
  const row = t.gas.sheets.Settings.data.find(r => r[0] === 'Coach PIN');
  row[1] = 424242;
  assert.equal(t.call('424242', 'me').role, 'coach');
});

test('coach decides what each parent can do', () => {
  const t = setup();
  const { pat, sam, g1, g2, ava } = seed(t);
  const grant = (p, perms) => t.coach('saveParent', { id: p.id, name: p.name, perms });

  // Defaults: no season stats; box-score fixes allowed.
  assert.throws(() => t.call(pat.pin, 'all'), /Only the coach/);
  t.call(pat.pin, 'record', { gameId: g1.id, events: [{ ...ev(ava.id, 'REB'), fix: true }] });

  // Turn off box-score fixes: taps still work, fixes don't.
  grant(pat, { fixStats: false });
  assert.equal(t.call(pat.pin, 'game', { gameId: g1.id }).canFix, false);
  assert.throws(() => t.call(pat.pin, 'record', { gameId: g1.id, events: [{ ...ev(ava.id, 'REB'), fix: true }] }), /permission/);
  assert.equal(t.call(pat.pin, 'record', { gameId: g1.id, events: [ev(ava.id, 'REB')] }).saved, 1);

  // Track any game.
  grant(pat, { trackAny: true });
  assert.deepEqual(t.call(pat.pin, 'scorerHome').games.map(g => g.id).sort(), [g1.id, g2.id].sort());
  assert.equal(t.call(pat.pin, 'record', { gameId: g2.id, events: [ev(ava.id, 'AST')] }).saved, 1);

  // Read-only season stats: can see everything except PINs, can't edit.
  grant(sam, { viewStats: true });
  const seen = t.call(sam.pin, 'all');
  assert.ok(seen.boxes[g1.id]);
  assert.equal(seen.parents[0].pin, undefined, 'PINs stay coach-only');
  assert.equal(seen.appUrl, '');
  assert.throws(() => t.call(sam.pin, 'savePlayer', { name: 'X' }), /Only the coach/);
  t.coach('setStatus', { gameId: g1.id, status: 'final' });
  const box = t.call(sam.pin, 'game', { gameId: g1.id });
  assert.equal(box.canTrack, false, 'viewer opens final game read-only');
  assert.throws(() => t.call(sam.pin, 'record', { gameId: g1.id, events: [ev(ava.id, 'AST')] }), /final/);

  // Assistant coach: manage roster & games, but never people/PINs.
  grant(sam, { manage: true });
  assert.equal(t.call(sam.pin, 'savePlayer', { name: 'New Kid', number: '9' }).players.length, 3);
  assert.equal(t.call(sam.pin, 'record', { gameId: g1.id, events: [ev(ava.id, 'AST')] }).saved, 1, 'can fix final games');
  assert.throws(() => t.call(sam.pin, 'saveParent', { name: 'Y' }), /Only the coach/);
  assert.throws(() => t.call(sam.pin, 'deleteGame', { id: g1.id }), /Only the coach/);
});

test('opponent players are tracked by number per game', () => {
  const t = setup();
  const { pat, g1 } = seed(t);
  const r = t.call(pat.pin, 'setOppRoster', { gameId: g1.id, roster: '4 Smith, #12, 23 Jones\n12 dup, x' });
  assert.deepEqual(r.oppRoster, [{ number: '4', name: 'Smith' }, { number: '12', name: '' }, { number: '23', name: 'Jones' }]);
  t.call(pat.pin, 'record', { gameId: g1.id, events: [ev('opp:23', 'FG3M'), ev('opp:23', 'FG3A'), ev('opp:team', 'TO'), ev('opp:4', 'PF')] });
  assert.throws(() => t.call(pat.pin, 'record', { gameId: g1.id, events: [ev('opp:abc', 'REB')] }), /Unknown player/);
  assert.throws(() => t.call(pat.pin, 'record', { gameId: g1.id, events: [ev('opp:4', 'GP')] }), /Bad stat/);
  const g = t.call(pat.pin, 'game', { gameId: g1.id });
  assert.equal(g.game.oppRoster.length, 3);
  assert.deepEqual(g.box['opp:23'], { FG3M: 1, FG3A: 1 });
  assert.deepEqual(g.box['opp:team'], { TO: 1 });
  // Coach can also set it from the game form.
  const all = t.coach('saveGame', { ...g.game, oppRoster: [{ number: '7', name: 'Lee' }] });
  assert.deepEqual(all.games.find(x => x.id === g1.id).oppRoster, [{ number: '7', name: 'Lee' }]);
});

test('older spreadsheets get the new columns added', () => {
  const gas = createGas();
  gas.context.setup();
  // Simulate the first version's Parents/Games headers.
  gas.sheets.Parents.data[0] = ['ID', 'Name', 'PIN', 'Active'];
  gas.sheets.Parents.data.push(['U1', 'Old Parent', '5555', true]);
  gas.sheets.Games.data[0] = ['ID', 'Date', 'Opponent', 'Location', 'Scorer ID', 'Status', 'Notes'];
  // A new execution of the new code against the same spreadsheet.
  const again = createGas();
  for (const k of Object.keys(gas.sheets)) again.sheets[k] = gas.sheets[k];
  again.context.setup();
  assert.deepEqual(gas.sheets.Parents.data[0].slice(4), ['Track Any', 'Fix Stats', 'View Stats', 'Manage', 'Players', 'See Own Players', 'Email', 'Phone', 'Invited', 'Track Stats', 'See Stats', 'Watch Live']);
  assert.equal(gas.sheets.Events.data[0][7], 'Book');
  assert.equal(gas.sheets.Games.data[0][7], 'Opp Roster');
  const me = again.api({ pin: '5555', action: 'me' });
  assert.deepEqual(me.perms, { trackAny: false, fixStats: true, viewStats: false, manage: false, viewOwn: false, viewLive: false, trackGroups: ['scoring', 'reb', 'ast', 'stl', 'blk', 'to', 'pf', 'opp'], viewGroups: ['scoring', 'reb', 'ast', 'stl', 'blk', 'to', 'pf'] });
});

test('coach can add many games at once', () => {
  const t = setup();
  const all = t.coach('addGames', { list: [
    { date: '2026-11-10', opponent: 'School A', location: 'home' },
    { date: '2026-11-12', opponent: 'School B', location: 'neutral', notes: 'Tournament' },
  ] });
  assert.deepEqual(all.games.map(g => [g.date, g.opponent, g.location, g.status, g.notes]), [
    ['2026-11-10', 'School A', 'home', 'scheduled', ''],
    ['2026-11-12', 'School B', 'neutral', 'scheduled', 'Tournament'],
  ]);
  assert.throws(() => t.coach('addGames', { list: [{ date: 'soon', opponent: 'X' }] }), /date/);
});

test('player-parents keep their own record without touching official stats', () => {
  const t = setup();
  const { pat, sam, g1, g2, ava, ben } = seed(t);
  // Sam is assigned to Ava only, and may see her stats.
  let all = t.coach('saveParent', { id: sam.id, name: sam.name, players: [ava.id, 'bogus'], perms: { viewOwn: true } });
  assert.deepEqual(all.parents.find(p => p.id === sam.id).players, [ava.id]);

  const home = t.call(sam.pin, 'scorerHome');
  assert.deepEqual(home.myPlayers.map(p => p.id), [ava.id]);
  assert.deepEqual(home.playerGames.map(g => g.id).sort(), [g1.id, g2.id].sort(), 'any non-final game');
  assert.deepEqual(home.games.map(g => g.id), [g2.id], 'still keeps team stats for their assigned game');

  // Pat keeps the official team stats for game 1; Sam keeps a personal record of Ava at the same time.
  t.call(pat.pin, 'record', { gameId: g1.id, events: [ev(ava.id, 'FG2M'), ev(ava.id, 'FG2A'), ev(ben.id, 'REB')] });
  t.call(sam.pin, 'record', { gameId: g1.id, mode: 'personal', events: [ev(ava.id, 'FG2M'), ev(ava.id, 'FG2A'), ev(ava.id, 'FG2M'), ev(ava.id, 'FG2A'), ev(ava.id, 'STL')] });
  assert.throws(() => t.call(sam.pin, 'record', { gameId: g1.id, mode: 'personal', events: [ev(ben.id, 'REB')] }), /assigned players/);
  assert.throws(() => t.call(sam.pin, 'record', { gameId: g1.id, mode: 'personal', events: [ev('', 'OPP', 2)] }), /assigned players/);
  assert.throws(() => t.call(sam.pin, 'record', { gameId: g1.id, events: [ev(ava.id, 'REB')] }), /isn't assigned/, 'not the team scorer for game 1');

  const official = t.call(pat.pin, 'game', { gameId: g1.id });
  assert.deepEqual(official.box[ava.id], { FG2M: 1, FG2A: 1 }, 'official stats untouched');
  const personal = t.call(sam.pin, 'game', { gameId: g1.id, mode: 'personal' });
  assert.equal(personal.mode, 'personal');
  assert.deepEqual(personal.players.map(p => p.id), [ava.id]);
  assert.deepEqual(personal.box[ava.id], { FG2M: 2, FG2A: 2, STL: 1 });

  // Coach sees both, side by side.
  const coachView = t.coach('game', { gameId: g1.id });
  assert.deepEqual(coachView.parentBooks, [{ id: sam.id, name: 'Sam Other', box: { [ava.id]: { FG2M: 2, FG2A: 2, STL: 1 } } }]);
  assert.equal(t.coach('all').boxes[g1.id][ava.id].FG2M, 1, 'season uses official stats only');
  assert.equal(t.call(pat.pin, 'game', { gameId: g1.id }).parentBooks, undefined, 'only the coach sees parent records');

  // viewOwn: official numbers for their players only.
  const mine = t.call(sam.pin, 'scorerHome').myStats;
  assert.deepEqual(mine.map(x => Object.keys(x.box)), [[ava.id]]);
  assert.deepEqual(mine[0].box[ava.id], { FG2M: 1, FG2A: 1 });
  // Without the switch, nothing.
  t.coach('saveParent', { id: sam.id, name: sam.name, players: [ava.id], perms: { viewOwn: false } });
  assert.equal(t.call(sam.pin, 'scorerHome').myStats, undefined);

  // Final games close the personal record too.
  t.coach('setStatus', { gameId: g1.id, status: 'final' });
  assert.throws(() => t.call(sam.pin, 'record', { gameId: g1.id, mode: 'personal', events: [ev(ava.id, 'REB')] }), /final/);
});

// ---- One-button setup from the spreadsheet menu --------------------------------------------

function scriptApiFake(state) {
  return (url, o) => {
    if (state.apiOff) return { code: 403, body: { error: { message: 'User has not enabled the Apps Script API. Enable it by visiting https://script.google.com/home/usersettings then retry.' } } };
    if (url.endsWith('/versions') && o.method === 'post') return { code: 200, body: { versionNumber: ++state.version } };
    if (url.endsWith('/deployments') && o.method === 'get') return { code: 200, body: { deployments: state.deployments } };
    if (url.endsWith('/deployments') && o.method === 'post') {
      const d = { deploymentId: 'dep1', entryPoints: [{ entryPointType: 'WEB_APP', webApp: { url: 'https://script.google.com/macros/s/dep1/exec' } }] };
      state.deployments.push(d);
      return { code: 200, body: d };
    }
    if (/\/deployments\/dep1$/.test(url) && o.method === 'put') return { code: 200, body: state.deployments.find(d => d.deploymentId === 'dep1') };
    return { code: 404, body: { error: { message: 'not found' } } };
  };
}

test('menu setup publishes the app once and shows the link and coach PIN', () => {
  const state = { version: 0, deployments: [{ deploymentId: 'HEAD', entryPoints: [{ entryPointType: 'WEB_APP', webApp: { url: 'https://script.google.com/macros/s/x/dev' } }] }] };
  const gas = createGas({ fetch: scriptApiFake(state), appUrl: null });
  gas.context.onOpen();
  assert.deepEqual(gas.dialogs[0].menu.map(m => m[1]), ['setupApp', 'showAppInfo']);

  gas.context.setupApp();
  const shown = gas.dialogs.pop();
  assert.equal(shown.title, 'Your app is ready');
  assert.match(shown.html, /macros\/s\/dep1\/exec/);
  const pin = gas.sheets.Settings.data.find(r => r[0] === 'Coach PIN')[1];
  assert.match(shown.html, new RegExp(String(pin)));
  assert.ok(gas.sheets.Players && gas.sheets.Games, 'tabs created');

  // Running it again publishes an update to the SAME link (no second deployment).
  gas.context.setupApp();
  assert.equal(state.deployments.length, 2, 'HEAD + one web app deployment');
  assert.ok(gas.fetches.some(f => f.method === 'put' && f.body.deploymentConfig.versionNumber === 2));
  gas.context.showAppInfo();
  assert.match(gas.dialogs.pop().html, /dep1\/exec/);
});

test('menu setup explains the Apps Script API switch, and retry works after it is turned on', () => {
  const state = { version: 0, deployments: [], apiOff: true };
  const gas = createGas({ fetch: scriptApiFake(state), appUrl: null });
  gas.context.setupApp();
  const shown = gas.dialogs.pop();
  assert.equal(shown.title, 'One more step');
  assert.match(shown.html, /usersettings/);
  assert.equal(gas.context.retrySetup_ui().ok, false);
  state.apiOff = false;
  const r = gas.context.retrySetup_ui();
  assert.equal(r.ok, true);
  assert.match(r.html, /dep1\/exec/);
});

test('web-app visitors cannot call the setup functions (they reveal the coach PIN)', () => {
  const gas = createGas({ fetch: scriptApiFake({ version: 0, deployments: [] }), activeUser: '' });
  gas.context.setup();
  for (const fn of ['setupApp', 'showAppInfo', 'retrySetup_ui']) {
    assert.throws(() => gas.context[fn](), /Only the owner/, fn);
  }
  assert.equal(gas.dialogs.length, 0);
  assert.equal(gas.fetches.length, 0);
  gas.users.active = 'someone-else@example.com';
  assert.throws(() => gas.context.retrySetup_ui(), /Only the owner/);
});

test('a copied spreadsheet gets its own coach PIN and no parents', () => {
  const original = createGas({ sheetId: 'sheet-A' });
  original.context.setup();
  original.api({ pin: original.sheets.Settings.data.find(r => r[0] === 'Coach PIN')[1], action: 'saveParent', data: { name: 'Pat' } });
  const oldPin = String(original.sheets.Settings.data.find(r => r[0] === 'Coach PIN')[1]);
  // Same data opened as a different spreadsheet (File → Make a copy).
  const copy = createGas({ sheetId: 'sheet-B' });
  for (const k of Object.keys(original.sheets)) copy.sheets[k] = { ...original.sheets[k], data: JSON.parse(JSON.stringify(original.sheets[k].data)) };
  for (const k of Object.keys(copy.sheets)) Object.setPrototypeOf(copy.sheets[k], Object.getPrototypeOf(original.sheets[k]));
  copy.context.setup();
  const newPin = String(copy.sheets.Settings.data.find(r => r[0] === 'Coach PIN')[1]);
  assert.notEqual(newPin, oldPin);
  assert.equal(copy.sheets.Settings.data.find(r => r[0] === 'Sheet ID')[1], 'sheet-B');
  assert.equal(copy.sheets.Parents.data.slice(1).filter(r => r.some(v => v !== '')).length, 0);
  assert.throws(() => copy.api({ pin: oldPin, action: 'me' }), /AUTH/);
  // Opening the original again changes nothing.
  original.context.setup();
  assert.equal(String(original.sheets.Settings.data.find(r => r[0] === 'Coach PIN')[1]), oldPin);
});

test('coach can email an invite, only to the address saved for that person', () => {
  const t = setup();
  let all = t.coach('saveParent', { name: 'Jamie Lee', email: 'Jamie@Example.com', phone: '(555) 123-4567' });
  let jamie = all.parents[0];
  assert.equal(jamie.email, 'jamie@example.com');
  assert.equal(jamie.phone, '5551234567');
  assert.equal(jamie.invited, '');
  assert.throws(() => t.coach('saveParent', { name: 'X', email: 'not-an-email' }), /email/);
  assert.throws(() => t.coach('saveParent', { name: 'X', phone: '12345' }), /phone/);

  const body = 'Hi Jamie! App: https://x/exec Your PIN: ' + jamie.pin;
  all = t.coach('emailInvite', { id: jamie.id, subject: 'Team stats app', body, to: 'attacker@evil.com' });
  assert.equal(t.gas.mails.length, 1);
  assert.equal(t.gas.mails[0].to, 'jamie@example.com', 'ignores any other address');
  assert.equal(t.gas.mails[0].body, body);
  jamie = all.parents[0];
  assert.ok(jamie.invited, 'marked as invited');
  assert.throws(() => t.coach('emailInvite', { id: jamie.id, body: 'no pin here' }), /PIN/);

  // Editing without changes keeps the invited mark; a new PIN clears it (old invite is out of date).
  all = t.coach('saveParent', { id: jamie.id, name: jamie.name, email: jamie.email, phone: jamie.phone });
  assert.ok(all.parents[0].invited);
  all = t.coach('saveParent', { id: jamie.id, name: jamie.name, email: jamie.email, phone: jamie.phone, newPin: true });
  assert.equal(all.parents[0].invited, '');

  // Parents can't send invites or see contact details.
  const other = t.coach('saveParent', { name: 'Sam', email: 'sam@example.com' }).parents.find(p => p.name === 'Sam');
  assert.throws(() => t.call(other.pin, 'emailInvite', { id: jamie.id, body }), /Only the coach/);
  t.coach('saveParent', { id: other.id, name: 'Sam', email: 'sam@example.com', perms: { viewStats: true } });
  const seen = t.call(other.pin, 'all').parents;
  assert.ok(seen.every(p => p.email === undefined && p.phone === undefined));

  // A person without an email can't be emailed.
  const noEmail = t.coach('saveParent', { name: 'Kim' }).parents.find(p => p.name === 'Kim');
  assert.throws(() => t.coach('emailInvite', { id: noEmail.id, body: 'PIN ' + noEmail.pin }), /email address/);
});

test('plays record their quarter; the box score gets scoring and team fouls by quarter', () => {
  const t = setup();
  const { pat, g1, ava, ben } = seed(t);
  const q = (e, period) => ({ ...e, period });
  t.call(pat.pin, 'record', { gameId: g1.id, events: [
    q(ev(ava.id, 'FG2M'), 1), q(ev(ava.id, 'FG2A'), 1), q(ev(ben.id, 'PF'), 1), q(ev('', 'OPP', 3), 1),
    q(ev(ava.id, 'FG3M'), 2), q(ev(ava.id, 'FG3A'), 2), q(ev(ben.id, 'FTM'), 2), q(ev(ben.id, 'FTA'), 2),
    q(ev('opp:23', 'FG2M'), 2), q(ev('opp:23', 'PF'), 2), q(ev('opp:23', 'PF'), 2),
    q(ev(ava.id, 'FG3M', -1), 2), // undo
    q(ev(ava.id, 'REB'), 5), // overtime
    q(ev(ben.id, 'REB'), 42), // bad period is ignored, play still saved
  ] });
  const g = t.call(pat.pin, 'game', { gameId: g1.id });
  assert.deepEqual(g.periods, {
    1: { us: 2, opp: 3, usPF: 1, oppPF: 0 },
    2: { us: 1, opp: 2, usPF: 0, oppPF: 2 },
    5: { us: 0, opp: 0, usPF: 0, oppPF: 0 },
  });
  assert.equal(g.currentPeriod, 5);
  assert.deepEqual(g.periodBoxes[5], { [ava.id]: { REB: 1 } }, 'overtime box score');
  assert.deepEqual(g.periodBoxes[2][ava.id], { FG3M: 0, FG3A: 1 });
  assert.deepEqual(g.periodBoxes[1]._team, { OPP: 3 });
  assert.equal(g.box[ben.id].REB, 1, 'play with a bad period still counts');
  // Sum by quarter matches the box score total.
  assert.equal(2 + 1, 2 * (g.box[ava.id].FG2M || 0) + 3 * (g.box[ava.id].FG3M || 0) + (g.box[ben.id].FTM || 0));
});

test('coach chooses which stats each parent can enter', () => {
  const t = setup();
  const { pat, sam, g1, ava, ben } = seed(t);
  // Pat: rebounds and assists only, no opponent stats. Sam also keeps stats for game 1 (split the work).
  t.coach('saveParent', { id: pat.id, name: pat.name, trackGroups: ['reb', 'ast'] });
  const all = t.coach('saveGame', { ...t.coach('all').games.find(g => g.id === g1.id), scorerIds: [pat.id, sam.id] });
  assert.deepEqual(all.games.find(g => g.id === g1.id).scorerIds, [pat.id, sam.id]);
  assert.equal(t.gas.sheets.Parents.data.find(r => r[0] === pat.id)[13], 'reb,ast');

  assert.equal(t.call(pat.pin, 'me').perms.trackGroups.join(), 'reb,ast');
  assert.equal(t.call(pat.pin, 'record', { gameId: g1.id, events: [ev(ava.id, 'REB'), ev(ben.id, 'AST'), ev(ava.id, 'GP')] }).saved, 3);
  assert.throws(() => t.call(pat.pin, 'record', { gameId: g1.id, events: [ev(ava.id, 'FG2M')] }), /not set up to enter/);
  assert.throws(() => t.call(pat.pin, 'record', { gameId: g1.id, events: [ev('', 'OPP', 2)] }), /not set up to enter/);
  assert.throws(() => t.call(pat.pin, 'record', { gameId: g1.id, events: [ev('opp:4', 'REB')] }), /not set up to enter/);
  // Sam (all stats by default) keeps scoring in the same game.
  assert.equal(t.call(sam.pin, 'record', { gameId: g1.id, events: [ev(ava.id, 'FG2M'), ev(ava.id, 'FG2A'), ev('', 'OPP', 2)] }).saved, 3);
  // Both see the same live game while tracking it.
  assert.equal(t.call(pat.pin, 'game', { gameId: g1.id }).box[ava.id].FG2M, 1);

  // Nothing allowed = can't enter anything except who's playing.
  t.coach('saveParent', { id: pat.id, name: pat.name, trackGroups: [] });
  assert.equal(t.gas.sheets.Parents.data.find(r => r[0] === pat.id)[13], '-');
  assert.deepEqual(t.call(pat.pin, 'me').perms.trackGroups, []);
  assert.throws(() => t.call(pat.pin, 'record', { gameId: g1.id, events: [ev(ava.id, 'REB')] }), /not set up/);

  // Removing a parent takes them off the game but keeps the other stat keeper.
  const after = t.coach('deleteParent', { id: pat.id });
  assert.deepEqual(after.games.find(g => g.id === g1.id).scorerIds, [sam.id]);
});

test('team stat keepers cannot see stats after the game unless the coach allows it', () => {
  const t = setup();
  const { pat, sam, g1, ava } = seed(t);
  t.call(pat.pin, 'record', { gameId: g1.id, events: [ev(ava.id, 'FG2M'), ev(ava.id, 'FG2A'), ev(ava.id, 'REB'), ev(ava.id, 'STL'), ev('', 'OPP', 3)].map(e => ({ ...e, period: 1 })) });
  t.call(pat.pin, 'setStatus', { gameId: g1.id, status: 'final' });
  // Default: nothing afterwards.
  assert.throws(() => t.call(pat.pin, 'game', { gameId: g1.id }), /final/);
  assert.throws(() => t.call(pat.pin, 'all'), /Only the coach/);

  // Sam may see the whole team, but only rebounds and steals.
  t.coach('saveParent', { id: sam.id, name: sam.name, perms: { viewStats: true }, viewGroups: ['reb', 'stl'] });
  const seen = t.call(sam.pin, 'all');
  assert.deepEqual(seen.boxes[g1.id][ava.id], { REB: 1, STL: 1 });
  assert.equal(seen.boxes[g1.id]._team, undefined, 'no opponent score without scoring');
  const game = t.call(sam.pin, 'game', { gameId: g1.id });
  assert.deepEqual(game.box[ava.id], { REB: 1, STL: 1 });
  assert.deepEqual(game.periods[1], {});
  assert.deepEqual(game.periodBoxes[1][ava.id], { REB: 1, STL: 1 });

  // Coach always sees everything.
  assert.deepEqual(t.coach('all').boxes[g1.id][ava.id], { FG2M: 1, FG2A: 1, REB: 1, STL: 1 });

  // Own-player viewers are filtered the same way.
  t.coach('saveParent', { id: sam.id, name: sam.name, players: [ava.id], perms: { viewOwn: true }, viewGroups: ['scoring'] });
  assert.deepEqual(t.call(sam.pin, 'scorerHome').myStats[0].box[ava.id], { FG2M: 1, FG2A: 1 });
});

test('offensive and defensive rebounds are separate stats in the rebounds group', () => {
  const t = setup();
  const { pat, sam, g1, ava } = seed(t);
  t.coach('saveParent', { id: pat.id, name: pat.name, trackGroups: ['reb'] });
  assert.equal(t.call(pat.pin, 'record', { gameId: g1.id, events: [ev(ava.id, 'OREB'), ev(ava.id, 'DREB'), ev(ava.id, 'DREB')] }).saved, 3);
  t.coach('saveParent', { id: sam.id, name: sam.name, perms: { viewStats: true }, viewGroups: ['reb'] });
  assert.deepEqual(t.call(sam.pin, 'all').boxes[g1.id][ava.id], { OREB: 1, DREB: 2 });
  t.coach('saveParent', { id: sam.id, name: sam.name, perms: { viewStats: true }, viewGroups: ['ast'] });
  assert.equal(t.call(sam.pin, 'all').boxes[g1.id][ava.id], undefined);
});

// ---- game-end emails ----

function playGame(t, s) {
  t.call(s.pat.pin, 'record', { gameId: s.g1.id, events: [
    ev(s.ava.id, 'GP'), ev(s.ben.id, 'GP'),
    ev(s.ava.id, 'FG3M', 1, 1), ev(s.ava.id, 'FG3A', 1, 1), ev(s.ava.id, 'FG2M', 2, 1), ev(s.ava.id, 'FG2A', 3, 1),
    ev(s.ava.id, 'REB'), ev(s.ava.id, 'AST'), ev(s.ava.id, 'PF'),
    ev(s.ben.id, 'FTM', 2, 2), ev(s.ben.id, 'FTA', 3, 2), ev(s.ben.id, 'OREB'), ev(s.ben.id, 'DREB'), ev(s.ben.id, 'STL'),
    ev('opp:team', 'OPP', 4, 1), ev('opp:7', 'FG2M', 2, 2),
  ] });
}

test('a parent ending a game emails the coach a summary', () => {
  const t = setup();
  const s = seed(t);
  playGame(t, s);
  assert.equal(t.gas.mails.length, 0);
  t.call(s.pat.pin, 'setStatus', { gameId: s.g1.id, status: 'final' });
  assert.equal(t.gas.mails.length, 1);
  const m = t.gas.mails[0];
  assert.equal(m.to, 'coach@example.com');
  assert.equal(m.subject, 'Final: My Team 9 \u2013 Valley 8');
  assert.match(m.body, /2026-11-14 vs Valley/);
  assert.match(m.body, /Submitted by: Pat Parent/);
  assert.match(m.body, /Final score: 9\u20138 \(W\)/);
  assert.match(m.body, /Q1: 7\u20134/);
  assert.match(m.body, /Q2: 2\u20134/);
  assert.match(m.body, /#3 Ava Guard: 7 PTS, 1 REB, 1 AST, 0 STL, FG 3-4, 3P 1-1, FT 0-0, PF 1/);
  assert.match(m.body, /#23 Ben Center: 2 PTS, 2 REB, 0 AST, 1 STL, FG 0-0, 3P 0-0, FT 2-3, PF 0/);
  assert.match(m.body, /http:\/\/localhost:8080/);
});

test('the coach ending a game sends no email', () => {
  const t = setup();
  const s = seed(t);
  t.coach('setStatus', { gameId: s.g1.id, status: 'final' });
  assert.equal(t.gas.mails.length, 0);
});

test('game emails can be turned off, and unplayed players are left out', () => {
  const t = setup();
  const s = seed(t);
  assert.equal(t.coach('all').settings.gameEmails, true);
  assert.equal(t.coach('saveSettings', { gameEmails: false }).settings.gameEmails, false);
  t.call(s.pat.pin, 'setStatus', { gameId: s.g1.id, status: 'final' });
  assert.equal(t.gas.mails.length, 0);
  t.coach('saveSettings', { gameEmails: true });
  t.coach('setStatus', { gameId: s.g1.id, status: 'live' });
  playGame(t, s);
  t.call(s.pat.pin, 'setStatus', { gameId: s.g1.id, status: 'final' });
  assert.equal(t.gas.mails.length, 1);
  const g2mail = t.gas.mails[0];
  assert.doesNotMatch(g2mail.body, /opp:/);
});

test('a notify email override is used, validated, and hidden from non-coaches', () => {
  const t = setup();
  const s = seed(t);
  assert.throws(() => t.coach('saveSettings', { notifyEmail: 'nope' }), /doesn't look right/);
  const all = t.coach('saveSettings', { notifyEmail: 'assistant@example.org' });
  assert.equal(all.settings.notifyEmail, 'assistant@example.org');
  t.call(s.pat.pin, 'setStatus', { gameId: s.g1.id, status: 'final' });
  assert.equal(t.gas.mails.length, 1);
  assert.equal(t.gas.mails[0].to, 'assistant@example.org');
  assert.equal(t.coach('saveSettings', { notifyEmail: '' }).settings.notifyEmail, '');
  // Non-coach 'all' payloads never include it (settings come from all_ with a non-coach).
  const ctx = t.gas.context;
  const viewer = ctx.all_({ role: 'viewer', id: 'x', name: 'X', perms: { viewGroups: [], viewStats: true } });
  assert.equal(viewer.settings.notifyEmail, undefined);
  assert.equal(viewer.settings.gameEmails, undefined);
});

test('re-finalizing sends one email per change to final, from non-coach users only', () => {
  const t = setup();
  const s = seed(t);
  const { sam } = s;
  t.coach('saveParent', { id: sam.id, name: sam.name, perms: { manage: true } });
  t.call(s.pat.pin, 'setStatus', { gameId: s.g1.id, status: 'final' });
  assert.equal(t.gas.mails.length, 1);
  // Coach reopens and re-finalizes: no mail.
  t.coach('setStatus', { gameId: s.g1.id, status: 'live' });
  t.coach('setStatus', { gameId: s.g1.id, status: 'final' });
  assert.equal(t.gas.mails.length, 1);
  // Setting final again while already final: no mail.
  t.call(s.sam.pin, 'setStatus', { gameId: s.g1.id, status: 'final' });
  assert.equal(t.gas.mails.length, 1);
  // Coach sets live, then a manage user sets final: one more.
  t.coach('setStatus', { gameId: s.g1.id, status: 'live' });
  t.call(s.sam.pin, 'setStatus', { gameId: s.g1.id, status: 'final' });
  assert.equal(t.gas.mails.length, 2);
});

test('a mail failure does not stop a game from ending', () => {
  const gas = createGas({ mailFails: true });
  gas.context.setup();
  const pin = gas.sheets.Settings.data.find(r => r[0] === 'Coach PIN')[1];
  const t = { gas, coach: (action, data) => gas.api({ pin, action, data }), call: (p, action, data) => gas.api({ pin: p, action, data }) };
  const s = seed(t);
  const r = t.call(s.pat.pin, 'setStatus', { gameId: s.g1.id, status: 'final' });
  assert.equal(r.status, 'final');
  assert.equal(gas.mails.length, 0);
  assert.equal(t.coach('all').games.find(g => g.id === s.g1.id).status, 'final');
});

// ---------------------------------------------------------------------------
// Final score, timeouts and end of quarter
// ---------------------------------------------------------------------------
const gameOf = (t, id) => t.coach('all').games.find(g => g.id === id);

test('Final Score is saved when a game ends, cleared on reopen, and updated by coach fixes', () => {
  const t = setup();
  const { pat, g1, ava } = seed(t);
  assert.equal(gameOf(t, g1.id).finalScore, '');
  t.call(pat.pin, 'record', { gameId: g1.id, events: [ev(ava.id, 'FG3M'), ev(ava.id, 'FG3A'), ev('', 'OPP', 2)] });
  assert.equal(gameOf(t, g1.id).finalScore, '', 'not saved while the game is live');
  t.call(pat.pin, 'setStatus', { gameId: g1.id, status: 'final' });
  assert.equal(gameOf(t, g1.id).finalScore, '3-2');
  // Editing the game keeps the saved score.
  t.coach('saveGame', { ...gameOf(t, g1.id), notes: 'edited' });
  assert.equal(gameOf(t, g1.id).finalScore, '3-2');
  // Coach fixes a final game: the saved score follows.
  t.coach('record', { gameId: g1.id, events: [ev(ava.id, 'FTM'), ev(ava.id, 'FTA'), ev('', 'OPP', 3)] });
  assert.equal(gameOf(t, g1.id).finalScore, '4-5');
  assert.equal(gameOf(t, g1.id).status, 'final');
  // Reopening clears it.
  t.coach('setStatus', { gameId: g1.id, status: 'live' });
  assert.equal(gameOf(t, g1.id).finalScore, '');
  t.coach('setStatus', { gameId: g1.id, status: 'final' });
  assert.equal(gameOf(t, g1.id).finalScore, '4-5');
  t.coach('setStatus', { gameId: g1.id, status: 'scheduled' });
  assert.equal(gameOf(t, g1.id).finalScore, '');
  // New games start blank.
  const all = t.coach('addGames', { list: [{ date: '2026-12-01', opponent: 'New' }] });
  assert.equal(all.games.find(g => g.opponent === 'New').finalScore, '');
});

test('timeouts and end of quarter are team events that never change the score', () => {
  const t = setup();
  const { pat, sam, g1, ava } = seed(t);
  t.call(pat.pin, 'record', { gameId: g1.id, events: [ev(ava.id, 'FG2M', 1, 1), ev(ava.id, 'FG2A', 1, 1), ev('', 'OPP', 3, 1)] });
  const before = JSON.stringify(t.gas.context.gameTotals_(t.gas.context.findGame_(g1.id)));
  const marks = [ev('', 'TMO_US', 1, 1), ev('', 'TMO_OPP', 1, 2), ev('', 'EOQ', 1, 1)];
  // Even a parent who is given a player id gets it cleared.
  marks.push(ev(ava.id, 'TMO_US', 1, 2));
  assert.equal(t.call(pat.pin, 'record', { gameId: g1.id, events: marks }).saved, 4);
  const r = t.call(pat.pin, 'game', { gameId: g1.id });
  assert.equal(r.box._team.TMO_US, 2);
  assert.equal(r.box._team.TMO_OPP, 1);
  assert.equal(r.box._team.EOQ, 1);
  assert.equal(r.box[ava.id].TMO_US, undefined);
  assert.deepEqual(r.box[ava.id], { FG2M: 1, FG2A: 1 });
  assert.equal(JSON.stringify(t.gas.context.gameTotals_(t.gas.context.findGame_(g1.id))), before);
  assert.equal(r.periods[1].us, 2);
  assert.equal(r.periods[1].opp, 3);
  assert.equal(r.periods[1].usPF, 0);
  // Stored with time and period like any play.
  const rows = t.gas.sheets.Events.data.filter(x => x[3] === 'EOQ');
  assert.equal(rows.length, 1);
  assert.equal(rows[0][2], '');
  assert.equal(rows[0][8], 1);
  assert.ok(!isNaN(Date.parse(rows[0][5])));
  // Personal mode refuses them, and a parent not on the game can't add them.
  assert.throws(() => t.call(sam.pin, 'record', { gameId: g1.id, mode: 'personal', events: [ev('', 'TMO_US', 1, 1)] }), /assigned|official|players/i);
  const own = t.coach('saveParent', { name: 'Player Parent', players: [ava.id] }).parents.find(p => p.name === 'Player Parent');
  assert.throws(() => t.call(own.pin, 'record', { gameId: g1.id, mode: 'personal', events: [ev('', 'EOQ', 1, 1)] }), /official/);
  assert.throws(() => t.call(own.pin, 'record', { gameId: g1.id, mode: 'personal', events: [ev(ava.id, 'TMO_US', 1, 1)] }), /official/);
  assert.throws(() => t.call(sam.pin, 'record', { gameId: g1.id, events: [ev('', 'EOQ', 1, 1)] }), /isn't assigned/);
  // A scorer limited to one stat group can still log them.
  const limited = t.coach('saveParent', { name: 'Limited', trackGroups: ['reb'] }).parents.find(p => p.name === 'Limited');
  t.coach('saveGame', { ...gameOf(t, g1.id), scorerIds: [pat.id, limited.id] });
  assert.equal(t.call(limited.pin, 'record', { gameId: g1.id, events: [ev('', 'TMO_OPP', 1, 3)] }).saved, 1);
  // The coach's Final Score ignores them too.
  t.coach('setStatus', { gameId: g1.id, status: 'final' });
  assert.equal(gameOf(t, g1.id).finalScore, '2-3');
});

test('the Games header migration adds Final Score to an old sheet', () => {
  const gas = createGas();
  gas.context.setup();
  gas.sheets.Games.data[0] = ['ID', 'Date', 'Opponent', 'Location', 'Scorer ID', 'Status', 'Notes', 'Opp Roster'];
  gas.sheets.Games.data.push(['G1', '2026-11-14', 'Valley', 'home', '', 'final', '', '']);
  const again = createGas();
  for (const k of Object.keys(gas.sheets)) again.sheets[k] = gas.sheets[k];
  again.context.setup();
  assert.equal(gas.sheets.Games.data[0][8], 'Final Score');
  const pin = gas.sheets.Settings.data.find(r => r[0] === 'Coach PIN')[1];
  const games = again.api({ pin, action: 'all' }).games;
  assert.equal(games[0].finalScore, '');
  assert.equal(games[0].status, 'final');
});

// ---- Game-day reminder emails ----

function todayStr(gas) { return gas.context.Utilities.formatDate(new Date(), 'UTC', 'yyyy-MM-dd'); }

function gameDaySetup(on = true) {
  const t = setup();
  const s = seed(t);
  t.coach('saveParent', { id: s.pat.id, name: 'Pat Parent', email: 'pat@example.com' });
  const all = t.coach('saveGame', { date: todayStr(t.gas), opponent: 'Rivals', location: 'away', scorerIds: [s.pat.id, s.sam.id] });
  const today = all.games.find(g => g.opponent === 'Rivals');
  if (on) t.coach('saveSettings', { gameDayEmails: true, gameDayHour: 7 });
  return { t, ...s, today };
}

test('game-day reminder emails only the assigned parent with an email, once', () => {
  const { t, pat } = gameDaySetup();
  const r = t.gas.context.sendGameDayReminders();
  assert.deepEqual({ ...r }, { sent: 1, games: 1 });
  assert.equal(t.gas.mails.length, 1);
  const m = t.gas.mails[0];
  assert.equal(m.to, 'pat@example.com');
  assert.equal(m.subject, "Game day: you're keeping stats @ Rivals");
  assert.ok(m.body.includes('Hi Pat!'));
  assert.ok(m.body.includes('Your PIN: ' + pat.pin));
  assert.ok(m.body.includes('http://localhost:8080'));
  assert.ok(m.body.includes('Also keeping stats: Sam Other'));
  assert.ok(m.body.includes('Game over: submit final stats'));
  // Idempotent, including after the cache is gone (durable Reminded column).
  assert.equal(t.gas.context.sendGameDayReminders().sent, 0);
  t.gas.cache.clear();
  assert.equal(t.gas.context.sendGameDayReminders().sent, 0);
  assert.equal(t.gas.mails.length, 1);
  assert.equal(t.gas.sheets.Games.data.find(r => r[2] === 'Rivals')[9], pat.id);
});

test('game-day reminders skip final games and games on other days', () => {
  const { t, today } = gameDaySetup();
  t.coach('setStatus', { gameId: today.id, status: 'final' });
  assert.equal(t.gas.context.sendGameDayReminders().sent, 0);
  assert.equal(t.gas.mails.length, 0);
});

test('game-day reminders ignore other dates', () => {
  const t = setup();
  const { pat } = seed(t);
  t.coach('saveParent', { id: pat.id, name: 'Pat Parent', email: 'pat@example.com' });
  t.coach('saveSettings', { gameDayEmails: true });
  assert.equal(t.gas.context.sendGameDayReminders().sent, 0);
});

test('game-day setting off sends nothing; coach can send now, parents cannot', () => {
  const { t, pat } = gameDaySetup(false);
  assert.equal(t.gas.context.sendGameDayReminders().sent, 0);
  assert.equal(t.gas.mails.length, 0);
  assert.throws(() => t.call(pat.pin, 'sendGameDayNow'), /Only the coach/);
  assert.equal(t.coach('sendGameDayNow').sent, 1);
  assert.equal(t.coach('sendGameDayNow').sent, 0);
  assert.equal(t.gas.mails.length, 1);
});

test('game-day trigger is created once, replaced on save, and removed when off', () => {
  const t = setup();
  let all = t.coach('saveSettings', { gameDayEmails: true, gameDayHour: 8 });
  assert.equal(all.settings.gameDayEmails, true);
  assert.equal(all.settings.gameDayHour, 8);
  assert.equal(t.gas.triggers.length, 1);
  assert.equal(t.gas.triggers[0].hour, 8);
  assert.equal(t.gas.triggers[0].getHandlerFunction(), 'sendGameDayReminders');
  t.coach('saveSettings', { gameDayEmails: true, gameDayHour: 8 });
  assert.equal(t.gas.triggers.length, 1);
  t.coach('saveSettings', { gameDayHour: 9 });
  assert.equal(t.gas.triggers.length, 1);
  assert.equal(t.gas.triggers[0].hour, 9);
  all = t.coach('saveSettings', { gameDayEmails: false });
  assert.equal(t.gas.triggers.length, 0);
  assert.equal(all.settings.gameDayEmails, false);
  assert.throws(() => t.coach('saveSettings', { gameDayHour: 4 }), /between 5 AM and 11 AM/);
});

test('game-day settings are only sent to the coach', () => {
  const t = setup();
  const { pat } = seed(t);
  assert.ok('gameDayEmails' in t.coach('all').settings);
  const a = t.gas.context.all_({ role: 'scorer', id: pat.id, perms: { viewStats: true } });
  assert.equal(a.settings.gameDayEmails, undefined);
});

test('the Games header migration adds Reminded', () => {
  const gas = createGas();
  gas.context.setup();
  gas.sheets.Games.data[0] = ['ID', 'Date', 'Opponent', 'Location', 'Scorer ID', 'Status', 'Notes', 'Opp Roster', 'Final Score'];
  gas.sheets.Games.data.push(['G1', '2026-11-14', 'Valley', 'home', '', 'final', '', '', '3-2']);
  const again = createGas();
  for (const k of Object.keys(gas.sheets)) again.sheets[k] = gas.sheets[k];
  again.context.setup();
  assert.equal(gas.sheets.Games.data[0][9], 'Reminded');
  const pin = gas.sheets.Settings.data.find(r => r[0] === 'Coach PIN')[1];
  assert.equal(again.api({ pin, action: 'all' }).games[0].finalScore, '3-2');
});

test('editing a game keeps Reminded and Final Score', () => {
  const { t, pat, today } = gameDaySetup();
  t.gas.context.sendGameDayReminders();
  t.coach('saveGame', { id: today.id, date: today.date, opponent: 'Rivals II', location: 'home', scorerIds: [pat.id] });
  const row = t.gas.sheets.Games.data.find(r => r[2] === 'Rivals II');
  assert.equal(row[9], pat.id);
});

test('a mail failure does not throw or break the run', () => {
  const t = { gas: createGas({ mailFails: true }) };
  t.gas.context.setup();
  const pin = t.gas.sheets.Settings.data.find(r => r[0] === 'Coach PIN')[1];
  const coach = (action, data) => t.gas.api({ pin, action, data });
  coach('saveParent', { name: 'Pat', email: 'pat@example.com' });
  const pat = coach('all').parents[0];
  coach('saveGame', { date: todayStr(t.gas), opponent: 'Rivals', scorerIds: [pat.id] });
  assert.equal(coach('sendGameDayNow').sent, 0);
  assert.equal(coach('sendGameDayNow').sent, 0); // not marked reminded, so it would retry
});

// ---------------------------------------------------------------------------
// In-app settings: coach PIN, parent PINs, game rules, team colour
// ---------------------------------------------------------------------------

test('changeCoachPin validates, saves, and swaps the working PIN', () => {
  const t = setup();
  const { pat } = seed(t);
  assert.throws(() => t.coach('changeCoachPin', { current: '123', next: '987654' }), /current PIN isn't right/);
  for (const bad of ['123', '123456789', '012345', 'abcd12', '12 4', '']) {
    assert.throws(() => t.coach('changeCoachPin', { current: t.coachPin, next: bad }), /4 to 8 digits and can't start with 0/, 'bad: ' + bad);
  }
  assert.throws(() => t.coach('changeCoachPin', { current: t.coachPin, next: pat.pin }), /already used by someone else/);
  assert.throws(() => t.coach('changeCoachPin', { current: t.coachPin, next: t.coachPin }), /already used by someone else/);
  // A wrong current PIN does not count as a failed login.
  assert.equal(t.coach('me').role, 'coach');
  assert.throws(() => t.call(pat.pin, 'changeCoachPin', { current: t.coachPin, next: '7654321' }), /Only the coach/);

  assert.deepEqual(t.coach('changeCoachPin', { current: t.coachPin, next: '7654321' }), { ok: true });
  assert.equal(t.call('7654321', 'me').role, 'coach');
  assert.throws(() => t.call(t.coachPin, 'me'), /AUTH/);
  assert.equal(t.gas.sheets.Settings.data.find(r => r[0] === 'Coach PIN')[1], '7654321');
});

test('saveParent can set a custom PIN, with the same rules', () => {
  const t = setup();
  const { pat, sam } = seed(t);
  const edit = (p, extra) => t.coach('saveParent', { id: p.id, name: p.name, ...extra });
  // Mark Pat invited, then change the PIN: the invite is cleared.
  t.gas.context.writeRow_('Parents', t.gas.context.findRow_('Parents', pat.id)._row, { ...t.gas.context.findRow_('Parents', pat.id), Invited: '2026-01-01T00:00:00Z' });
  let all = edit(pat, { pin: '482913' });
  const p2 = all.parents.find(x => x.id === pat.id);
  assert.equal(p2.pin, '482913');
  assert.equal(t.call('482913', 'me').id, pat.id);
  assert.throws(() => t.call(pat.pin, 'me'), /AUTH/);
  assert.equal(t.gas.context.findRow_('Parents', pat.id).Invited, '');
  // Same PIN again is fine and keeps Invited.
  t.gas.context.writeRow_('Parents', t.gas.context.findRow_('Parents', pat.id)._row, { ...t.gas.context.findRow_('Parents', pat.id), Invited: 'x' });
  assert.equal(edit(pat, { pin: '482913' }).parents.find(x => x.id === pat.id).pin, '482913');
  assert.equal(t.gas.context.findRow_('Parents', pat.id).Invited, 'x');
  // Validation.
  assert.throws(() => edit(pat, { pin: t.coachPin }), /already used/);
  assert.throws(() => edit(pat, { pin: sam.pin }), /already used/);
  for (const bad of ['123', '123456789', '0123', 'ab12']) assert.throws(() => edit(pat, { pin: bad }), /4 to 8 digits/, bad);
  // newPin wins over pin.
  const r = edit(pat, { pin: '555666', newPin: true }).parents.find(x => x.id === pat.id);
  assert.notEqual(r.pin, '555666');
  // New person: custom or blank (auto).
  all = t.coach('saveParent', { name: 'New One', pin: '9090' });
  assert.equal(all.parents.find(x => x.name === 'New One').pin, '9090');
  assert.throws(() => t.coach('saveParent', { name: 'Dup', pin: '9090' }), /already used/);
  all = t.coach('saveParent', { name: 'Auto', pin: '' });
  assert.match(all.parents.find(x => x.name === 'Auto').pin, /^[1-9]\d{3}$/);
});

test('game rules: defaults, validation, and who receives them', () => {
  const t = setup();
  const { pat, g1 } = seed(t);
  const def = { foulOut: 5, bonusFouls: 5, timeouts: 5 };
  const pick = s => ({ foulOut: s.foulOut, bonusFouls: s.bonusFouls, timeouts: s.timeouts });
  assert.deepEqual(pick(t.coach('all').settings), def);
  for (const bad of [{ foulOut: 3 }, { foulOut: 7 }, { bonusFouls: 2 }, { bonusFouls: 11 }, { timeouts: -1 }, { timeouts: 11 }, { timeouts: 2.5 }, { foulOut: 'x' }]) {
    assert.throws(() => t.coach('saveSettings', bad), /must be a whole number from/, JSON.stringify(bad));
  }
  assert.deepEqual(pick(t.coach('all').settings), def, 'nothing saved by refused requests');
  const saved = t.coach('saveSettings', { foulOut: 4, bonusFouls: '7', timeouts: 0 });
  assert.deepEqual(pick(saved.settings), { foulOut: 4, bonusFouls: 7, timeouts: 0 });
  const rules = { foulOut: 4, bonusFouls: 7, timeouts: 0 };
  // A parent who may see stats gets them from `all`; a tracker gets them from scorerHome and game.
  const viewer = t.coach('saveParent', { id: pat.id, name: pat.name, perms: { viewStats: true } });
  assert.deepEqual(pick(t.call(pat.pin, 'all').settings), rules);
  assert.equal(t.call(pat.pin, 'all').settings.coachEmail, undefined, 'email settings stay private');
  t.coach('saveParent', { id: pat.id, name: pat.name, perms: { viewStats: false } });
  assert.deepEqual(pick(t.call(pat.pin, 'scorerHome').settings), rules);
  assert.deepEqual(t.call(pat.pin, 'game', { gameId: g1.id }).rules, rules);
  assert.deepEqual(t.coach('game', { gameId: g1.id }).rules, rules);
  assert.ok(viewer);
});

test('team colour accepts only presets and is sent to everyone', () => {
  const t = setup();
  const { pat, g1 } = seed(t);
  assert.equal(t.coach('all').settings.color, '#1c3d8c');
  for (const bad of ['#ff0000', 'red', '#1c3d8c; x', '<b>']) assert.throws(() => t.coach('saveSettings', { color: bad }), /team colors/, bad);
  assert.equal(t.coach('saveSettings', { color: '#7A1D2E' }).settings.color, '#7a1d2e');
  assert.equal(t.call(pat.pin, 'scorerHome').settings.color, '#7a1d2e');
  t.coach('saveParent', { id: pat.id, name: pat.name, perms: { viewStats: true } });
  assert.equal(t.call(pat.pin, 'all').settings.color, '#7a1d2e');
  for (const c of ['#1c3d8c', '#7a1d2e', '#1f5d3a', '#4b2a84', '#1d2433', '#b0242c']) assert.equal(t.coach('saveSettings', { color: c }).settings.color, c);
  assert.ok(g1);
});

test('doPost: JSON endpoint wraps api() for the offline app', () => {
  const t = setup();
  const post = body => {
    const out = t.gas.context.doPost({ postData: { contents: typeof body === 'string' ? body : JSON.stringify(body) } });
    assert.equal(out.mime, 'JSON');
    return JSON.parse(out.getContent());
  };
  const ok = post({ action: 'me', data: {}, pin: t.coachPin });
  assert.equal(ok.ok, true);
  assert.equal(ok.result.role, 'coach');
  const bad = post({ action: 'me', pin: '999999' });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /^AUTH:/);
  assert.equal(post({ action: 'me' }).ok, false, 'missing pin');
  for (const body of ['not json', '', '[1]', 'null', '{"action":']) {
    let r;
    assert.doesNotThrow(() => { r = post(body); }, body);
    assert.equal(r.ok, false, body);
    assert.equal(typeof r.error, 'string');
  }
  assert.doesNotThrow(() => t.gas.context.doPost(undefined));
  // Only actions in the table are reachable; names of other functions are not.
  for (const action of ['setup', 'doGet', 'constructor', '__proto__']) assert.equal(post({ action, pin: t.coachPin }).ok, false, action);
});

test('install link: built from the /exec link, coach-only, settable address', () => {
  // Not published yet (the mock's default link is not an /exec link): no install link.
  let t = setup();
  assert.equal(t.coach('all').installUrl, '');
  assert.throws(() => t.coach('emailInstallLink'), /Publish the app first/);

  const gas = createGas({ appUrl: 'https://script.google.com/macros/s/ABC/exec' });
  gas.context.setup();
  const pin = gas.sheets.Settings.data.find(r => r[0] === 'Coach PIN')[1];
  const coach = (action, data) => gas.api({ pin, action, data });
  let all = coach('all');
  assert.equal(all.settings.offlineApp, 'https://alexvinzant-ops.github.io/stattrack/');
  assert.equal(all.installUrl, 'https://alexvinzant-ops.github.io/stattrack/?api=' + encodeURIComponent('https://script.google.com/macros/s/ABC/exec'));

  // A parent never receives it (they get it inside their invite text instead).
  all = coach('saveParent', { name: 'Pat Parent' });
  const pat = all.parents[0];
  const pall = gas.context.all_({ role: 'scorer', id: pat.id, perms: { viewStats: true } });
  assert.equal(pall.installUrl, '');
  assert.equal(pall.settings.offlineApp, undefined);

  // Changing the address: a trailing slash is added; bad addresses are refused; blank resets.
  all = coach('saveSettings', { offlineApp: 'https://coach.github.io/hoops' });
  assert.equal(all.settings.offlineApp, 'https://coach.github.io/hoops/');
  assert.match(all.installUrl, /^https:\/\/coach\.github\.io\/hoops\/\?api=https%3A%2F%2Fscript/);
  assert.throws(() => coach('saveSettings', { offlineApp: 'http://evil.example/' }), /offline app address/);
  assert.throws(() => coach('saveSettings', { offlineApp: 'https://x.io/?a=1' }), /offline app address/);
  all = coach('saveSettings', { offlineApp: '' });
  assert.equal(all.settings.offlineApp, 'https://alexvinzant-ops.github.io/stattrack/');
  assert.throws(() => gas.api({ pin: pat.pin, action: 'saveSettings', data: { offlineApp: 'https://a.io/' } }), /coach/i);

  // Email it to the coach.
  coach('saveSettings', { notifyEmail: 'me@example.com' });
  const r = coach('emailInstallLink');
  assert.equal(r.to, 'me@example.com');
  const m = gas.mails[gas.mails.length - 1];
  assert.equal(m.to, 'me@example.com');
  assert.ok(m.body.indexOf(all.installUrl) >= 0);
  assert.match(m.body, /Add to Home Screen/);
  assert.throws(() => gas.api({ pin: pat.pin, action: 'emailInstallLink' }), /coach/i);
});

test('game-day email carries the install link once published', () => {
  const gas = createGas({ appUrl: 'https://script.google.com/macros/s/ABC/exec' });
  gas.context.setup();
  const body = gas.context.gameDayEmailText_({ location: 'home', opponent: 'Valley', date: '2026-11-19' }, { id: 'p1', name: 'Pat Parent', pin: '4321', perms: {} }, []).body;
  assert.match(body, /No Wi-Fi at the gym\? Install the offline app/);
  assert.ok(body.indexOf('https://alexvinzant-ops.github.io/stattrack/?api=' + encodeURIComponent('https://script.google.com/macros/s/ABC/exec')) >= 0);
});

test('install link uses the short form of a school account link', () => {
  const gas = createGas({ appUrl: 'https://script.google.com/a/macros/school.org/s/XYZ_1-a/exec' });
  gas.context.setup();
  const pin = gas.sheets.Settings.data.find(r => r[0] === 'Coach PIN')[1];
  const all = gas.api({ pin, action: 'all' });
  assert.equal(all.installUrl, 'https://alexvinzant-ops.github.io/stattrack/?api=' + encodeURIComponent('https://script.google.com/macros/s/XYZ_1-a/exec'));
});

test('"Watch live" viewers see live games read-only, with a play-by-play feed', () => {
  const t = setup();
  const { pat, sam, g1, g2, ava, ben } = seed(t);
  const today = new Date().toISOString().slice(0, 10);
  t.coach('saveParent', { id: sam.id, name: sam.name, perms: { viewLive: true } });

  // Not started yet: today's games are listed, but a game that isn't live can't be opened.
  const todayGame = t.coach('saveGame', { date: today, opponent: 'Today Prep', location: 'home', scorerId: pat.id }).games.find(g => g.opponent === 'Today Prep');
  assert.deepEqual(t.call(sam.pin, 'scorerHome').watchGames.map(g => g.id), [todayGame.id]);
  assert.throws(() => t.call(sam.pin, 'game', { gameId: g1.id }), /assigned/);

  // A made 2 (two rows), a miss, an undone 3, an opponent basket and a foul.
  t.call(pat.pin, 'record', { gameId: g1.id, events: [ev(ava.id, 'FG2M', 1, 1), ev(ava.id, 'FG2A', 1, 1), ev(ben.id, 'FG3A', 1, 1),
    ev(ben.id, 'FG3M', 1, 1), ev(ben.id, 'FG3A', 1, 1), ev(ben.id, 'FG3M', -1, 1), ev(ben.id, 'FG3A', -1, 1),
    ev('', 'OPP', 2, 1), ev(ava.id, 'PF', 1, 2), ev(ava.id, 'GP', 1, 1)] });
  assert.deepEqual(t.call(sam.pin, 'scorerHome').watchGames.map(g => g.id).sort(), [g1.id, todayGame.id].sort(), 'live game listed');

  const r = t.call(sam.pin, 'game', { gameId: g1.id });
  assert.equal(r.canTrack, false);
  assert.equal(r.canFix, false);
  assert.deepEqual(r.feed.map(p => [p.pid, p.stats.join('+'), p.d, p.period, p.us, p.them]), [
    [ava.id, 'FG2M+FG2A', 1, 1, 2, 0],
    [ben.id, 'FG3A', 1, 1, 2, 0],
    [ben.id, 'FG3M+FG3A', 1, 1, 5, 0],
    [ben.id, 'FG3M+FG3A', -1, 1, 2, 0],
    ['', 'OPP', 2, 1, 2, 2],
    [ava.id, 'PF', 1, 2, 2, 2],
  ]);
  assert.throws(() => t.call(sam.pin, 'record', { gameId: g1.id, events: [ev(ava.id, 'AST')] }), /assigned/);
  assert.throws(() => t.call(sam.pin, 'all'), /Only the coach/, 'no season stats');

  // Only the stats the coach lets them see: no scoring means no score and no shots in the feed.
  t.coach('saveParent', { id: sam.id, name: sam.name, perms: { viewLive: true }, viewGroups: ['pf'] });
  const limited = t.call(sam.pin, 'game', { gameId: g1.id });
  assert.deepEqual(limited.feed.map(p => p.stats.join('+')), ['PF']);
  assert.equal(limited.feed[0].us, undefined);

  // Final games stay open only if they're today's; older finals are closed to them.
  t.coach('setStatus', { gameId: g1.id, status: 'final' });
  assert.throws(() => t.call(sam.pin, 'game', { gameId: g1.id }), /final/);
  t.call(pat.pin, 'record', { gameId: todayGame.id, events: [ev(ava.id, 'AST', 1, 1)] });
  t.coach('setStatus', { gameId: todayGame.id, status: 'final' });
  t.coach('saveParent', { id: sam.id, name: sam.name, perms: { viewLive: true } });
  assert.equal(t.call(sam.pin, 'game', { gameId: todayGame.id }).feed.length, 1);
});
