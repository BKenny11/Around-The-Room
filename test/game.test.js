import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createRoomState, addPlayer, removePlayer, claimHost, startGame, resetToLobby,
  skipTurn, drawCard, publicState, sanitizeName, playerSlots, fillNames, setPacks, MAX_PLAYERS,
} from '../src/game.js';

const CARDS = [
  { id: 'base:0', pack: 'base', text: 'Everyone drinks.' },
  { id: 'players:0', pack: 'players', text: 'Vote between $p0 and $p1. Loser drinks.' },
  { id: 'players:1', pack: 'players', text: '$p0, $p1 and $p2 take a shot. $p0 goes first.' },
  { id: 'christmas:0', pack: 'christmas', text: 'Drink if you have ever re-gifted a present.' },
];

function room(...names) {
  const state = createRoomState('ABCD');
  names.forEach((n, i) => addPlayer(state, n, `tok${i}`));
  return state;
}

test('first player becomes host; ids are unique', () => {
  const s = room('Ann', 'Bob');
  assert.equal(s.hostId, s.players[0].id);
  assert.notEqual(s.players[0].id, s.players[1].id);
});

test('names are cleaned and de-duplicated', () => {
  assert.equal(sanitizeName('  Ann \n  Lee\u200b '), 'Ann Lee');
  assert.equal(sanitizeName('x'.repeat(50)).length, 20);
  assert.equal(sanitizeName('   '), null);
  assert.equal(sanitizeName(42), null);
  const s = room('Sam', 'sam', 'SAM');
  assert.deepEqual(s.players.map((p) => p.name), ['Sam', 'sam 2', 'SAM 3']);
});

test('room has a player cap', () => {
  const s = room(...Array.from({ length: MAX_PLAYERS }, (_, i) => `P${i}`));
  assert.ok(addPlayer(s, 'One more', 't').error);
});

test('playerSlots / fillNames', () => {
  assert.equal(playerSlots('Everyone drinks.'), 0);
  assert.equal(playerSlots('$p1 and $p0'), 2);
  assert.equal(playerSlots(CARDS[2].text), 3);
  const text = fillNames(CARDS[2].text, room('A', 'B', 'C').players);
  assert.ok(!text.includes('$p'));
  // $p0 appears twice and must resolve to the same person both times
  const first = text.split(',')[0];
  assert.ok(text.endsWith(`${first} goes first.`));
});

test('turns go around in order and wrap', () => {
  const s = room('A', 'B', 'C');
  s.settings.packs = ['base', 'christmas'];
  const cards = [
    { id: 'base:0', pack: 'base', text: 'x' }, { id: 'base:1', pack: 'base', text: 'y' },
    { id: 'base:2', pack: 'base', text: 'z' }, { id: 'base:3', pack: 'base', text: 'w' },
  ];
  startGame(s, cards);
  const drawers = [];
  for (let i = 0; i < 4; i++) drawers.push(drawCard(s, cards).entry.playerName);
  assert.deepEqual(drawers, ['A', 'B', 'C', 'A']);
});

test('every card in the selected packs is drawn exactly once, then the deck is empty', () => {
  const s = room('A', 'B', 'C');
  s.settings.packs = ['base', 'players'];
  startGame(s, CARDS);
  const seen = [];
  for (;;) {
    const r = drawCard(s, CARDS);
    if (r.error) break;
    seen.push(r.entry.cardId);
  }
  assert.deepEqual(seen.sort(), ['base:0', 'players:0', 'players:1']);
  assert.equal(s.deck.length, 0);
});

test('only cards from the selected packs go in the deck', () => {
  const s = room('A', 'B', 'C');
  s.settings.packs = ['christmas'];
  assert.deepEqual(startGame(s, CARDS), { count: 1 });
  assert.deepEqual(s.deck, ['christmas:0']);
  s.settings.packs = ['base', 'christmas'];
  startGame(s, CARDS);
  assert.deepEqual([...s.deck].sort(), ['base:0', 'christmas:0']);
});

test('starting with packs that contain no cards fails and changes nothing', () => {
  const s = room('A', 'B');
  s.settings.packs = ['nope'];
  assert.ok(startGame(s, CARDS).error);
  assert.equal(s.phase, 'lobby');
});

test('setPacks keeps valid unique ids, drops unknown ones, refuses an empty pick', () => {
  const s = room('A');
  const valid = ['base', 'players', 'christmas'];
  assert.equal(setPacks(s, ['christmas', 'christmas', 'bogus'], valid), true);
  assert.deepEqual(s.settings.packs, ['christmas']);
  assert.equal(setPacks(s, [], valid), false);
  assert.equal(setPacks(s, ['bogus'], valid), false);
  assert.equal(setPacks(s, 'base', valid), false);
  assert.deepEqual(s.settings.packs, ['christmas']); // unchanged after refusals
});

test('cards needing more names than players are skipped, never shown with blanks', () => {
  const s = room('A', 'B'); // players:1 needs three names
  startGame(s, CARDS);
  const texts = [];
  for (let r; !(r = drawCard(s, CARDS)).error;) texts.push(r.entry.text);
  assert.equal(texts.length, 2);
  assert.ok(texts.every((t) => !t.includes('$p') && !t.includes('undefined')));
});

test('removing a player keeps the turn pointer sensible and moves host', () => {
  const s = room('A', 'B', 'C', 'D');
  startGame(s, CARDS);
  s.turnIndex = 2; // C to draw
  removePlayer(s, s.players[0].id, new Set([s.players[1].id])); // host A leaves; B is online
  assert.equal(s.players[s.turnIndex].name, 'C');
  assert.equal(s.hostId, s.players[0].id);
  assert.equal(s.players[0].name, 'B');
  removePlayer(s, s.players[s.turnIndex].id); // C (current) leaves -> D is up
  assert.equal(s.players[s.turnIndex].name, 'D');
  removePlayer(s, s.players[1].id); // D (last, current) leaves -> wraps
  assert.equal(s.turnIndex, 0);
});

test('claimHost only works while the host is offline', () => {
  const s = room('A', 'B');
  const [a, b] = s.players;
  assert.equal(claimHost(s, b.id, new Set([a.id, b.id])), false);
  assert.equal(claimHost(s, b.id, new Set([b.id])), true);
  assert.equal(s.hostId, b.id);
});

test('new game returns to the lobby but keeps players', () => {
  const s = room('A', 'B');
  startGame(s, CARDS);
  drawCard(s, CARDS);
  resetToLobby(s);
  assert.equal(s.phase, 'lobby');
  assert.equal(s.players.length, 2);
  assert.deepEqual(s.history, []);
});

test('public state never leaks tokens', () => {
  const s = room('A', 'B');
  startGame(s, CARDS);
  const pub = publicState(s, new Set([s.players[0].id]), s.players[0].id);
  assert.ok(!JSON.stringify(pub).includes('tok0'));
  assert.deepEqual(pub.players.map((p) => p.connected), [true, false]);
  assert.equal(pub.turnId, s.players[0].id);
});
