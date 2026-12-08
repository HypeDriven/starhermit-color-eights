import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { platformSource } from '../tools/build-platform.mjs';

const context = {};
runInNewContext(platformSource(), context);
const game = context.game;
const R = context.CERules;
const plain = value => JSON.parse(JSON.stringify(value));
const seats = ['alice', 'bob', 'charlie', 'darcy'].map(name => ({ id: name, name }));
const now = 1_796_000_000_000;

function fixture(extra = { matchmaking: { queue: 'duel' } }, players = seats.slice(0, 2)) {
  const ctx = { sessionId: 'color-table', now, random: 0.13, players, ...extra };
  const opened = game.createSession(ctx);
  assert.equal(opened.ok, true);
  let table = plain(opened.sessionState);
  function keep(result) {
    if (result.ok && result.sessionState) table = plain(result.sessionState);
    return result;
  }
  function send(from, data) { return keep(game.onPlayerMessage({ ...ctx, sessionState: table, message: { from, data } })); }
  return { opened, state: () => table, send,
    command: (from, command, revision = table.revision) => send(from, { type: 'color-command', revision, command }),
    tick: (at, presence) => keep(game.onTick({ ...ctx, now: at, sessionState: table, ...(presence ? { presence } : {}) })),
  };
}

const view = (result, id) => result.broadcast.find(entry => entry.to[0] === id).data;

test('open match fills two seats with AI and compartmentalizes the hidden cards', () => {
  const match = fixture();
  const table = match.state();
  assert.equal(table.mode, 'open');
  assert.deepEqual(table.state.players.map(seat => seat.isAI), [false, false, true, true]);
  const alice = view(match.opened, 'alice');
  const bob = view(match.opened, 'bob');
  assert.equal(alice.viewer, 'alice');
  assert.deepEqual(plain(alice.state.players[0].hand), table.state.players[0].hand);
  assert.deepEqual(plain(bob.state.players[1].hand), table.state.players[1].hand);
  assert.equal(alice.state.players[1].hand.every(card => card.id.startsWith('seat-1-')), true);
  assert.equal(bob.state.players[0].hand.every(card => card.id.startsWith('seat-0-')), true);
  assert.equal(alice.state.drawPile.every(card => card.id.startsWith('stock-')), true);
  assert.equal(alice.state.drawPile.length, table.state.drawPile.length);
  assert.equal(alice.state.rng, undefined);
  assert.equal(alice.state.decorStream, undefined);
  assert.equal(alice.state.config.seed, 'online');
});

test('drawn card IDs are shown only to their recipient; both see the same committed commands', () => {
  const match = fixture();
  assert.equal(match.send('spectator', { type: 'color-sync' }).ok, false);
  assert.equal(match.command('bob', { type: 'draw', player: 'alice' }).ok, false);
  const first = match.command('alice', { type: 'draw', player: 'bob', id: 'client-fabricated' }, 0);
  assert.equal(first.ok, true);
  const a = view(first, 'alice');
  const b = view(first, 'bob');
  assert.deepEqual(plain(a.commands), plain(b.commands));
  assert.deepEqual(plain(a.commands), [{ type: 'draw', id: 'shared-1', player: 'alice' }]);
  assert.equal(a.events.some(event => event.ev === 'cardDrawn' && event.cardId), true);
  assert.equal(b.events.some(event => event.ev === 'cardDrawn' && event.cardId), false);
  assert.equal(b.events.some(event => event.ev === 'drew' && event.playableId), false);
  const stale = match.command('alice', { type: 'draw' }, 0);
  assert.equal(stale.ok, true);
  assert.equal(stale.sessionState, undefined);
  assert.equal(view(stale, 'alice').revision, 1);
  assert.deepEqual(plain(view(stale, 'alice').events), []);
});

test('authoritative clocks draw for an idle human and play each bot turn; the log replays', () => {
  const match = fixture();
  const deadline = match.state().deadline;
  assert.equal(match.tick(deadline - 1).sessionState, undefined);
  const timed = match.tick(deadline);
  assert.equal(view(timed, 'alice').events.some(event => event.ev === 'turnTimeout' && event.player === 'alice'), true);
  assert.equal(match.command('bob', { type: 'draw' }).ok, true);
  const when = match.state().botAt;
  assert.ok(when);
  assert.equal(match.tick(when - 1).sessionState, undefined);
  assert.equal(match.tick(when).ok, true);
  assert.equal(match.state().commands[2].player, 'color-eights-bot-1');
  if (match.state().botAt) assert.equal(match.tick(match.state().botAt).ok, true);
  const log = match.state().commands;
  let reproduced = plain(match.opened.sessionState.state);
  for (const cmd of log) {
    const result = R.applyCommand(reproduced, cmd);
    assert.equal(result.error, undefined);
    reproduced = result.state;
  }
  assert.equal(R.hashState(reproduced), R.hashState(match.state().state));
});

test('a friend room preserves trusted seat order and enables the selected house rules', () => {
  const room = { roomId: 'friends', metadata: { colorEights: true, stacking: true, swapHands: true, teams: true, callLast: true, drawToMatch: true },
    roster: seats.map(({ id }, slot) => ({ userId: id, slot, team: 0, ai: false })).reverse() };
  const match = fixture({ room }, seats.slice().reverse());
  const state = match.state().state;
  assert.equal(match.state().mode, 'friends');
  assert.deepEqual(state.players.map(p => p.id), seats.map(p => p.id));
  for (const key of ['teams', 'stacking', 'drawToMatch', 'swapHands', 'callLast']) assert.equal(state.config[key], true);
  assert.equal(R.partnerOf(state, 'alice'), 'charlie');
});

test('an AI owing a last-card call is handled before the regular active seat', () => {
  const match = fixture({ room: { metadata: { colorEights: true, callLast: true } } });
  const state = match.state().state;
  state.players[2].hand = state.players[2].hand.slice(0, 1);
  state.pendingLastCall = { player: 2 };
  const called = match.tick(now);
  assert.equal(view(called, 'alice').events.some(event => event.ev === 'lastCardCalled' && event.player === 'color-eights-bot-1'), true);
  assert.equal(match.state().state.currentPlayer, 0);
  assert.equal(match.state().commands[0].type, 'callLast');
});

test('online sessions cannot post arbitrary points and score submissions keep their route', () => {
  const match = fixture();
  const message = { type: 'result', scores: { 'high-score': 800 } };
  assert.equal(match.send('alice', message).ok, false);
  const ctx = { now, players: [seats[0], { id: 'house', ai: true }], message: { from: 'alice', data: message } };
  const opened = game.createSession(ctx);
  const score = game.onPlayerMessage({ ...ctx, sessionState: opened.sessionState });
  assert.equal(score.ok, true);
  assert.equal(score.scores['high-score'].alice, 800);
});

test('a full shared hand terminates and every accepted command replays from the same deal', () => {
  const match = fixture({ room: { metadata: { colorEights: true, teams: true, callLast: true, swapHands: true } } });
  let final;
  for (let i = 0; i < 1500 && !final; i++) {
    const table = match.state();
    let next;
    if (table.botAt !== null) next = match.tick(table.botAt);
    else {
      const s = table.state;
      const active = s.players[(s.pendingColorChoice || s.pendingSwapChoice || {}).player ?? s.currentPlayer];
      const action = R.aiChoose(s, active.id, 'medium');
      assert.ok(action);
      next = match.command(active.id, action);
    }
    assert.equal(next.ok, true, next.error);
    final = next.result;
  }
  assert.equal(final?.kind, 'color-eights-hand');
  assert.equal(final.winners.length, 2);
  const log = match.state().commands;
  let replayed = plain(match.opened.sessionState.state);
  for (const action of log) {
    const step = R.applyCommand(replayed, action);
    assert.equal(step.error, undefined, step.reason);
    replayed = step.state;
  }
  assert.equal(R.hashState(replayed), R.hashState(match.state().state));
});
