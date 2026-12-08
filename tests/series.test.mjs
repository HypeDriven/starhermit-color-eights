import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSeries, handConfig, nextSeriesHand, restoreSeries, saveSeriesHand } from '../native/series-model.ts';
import '../js/rules.js';

const R = globalThis.CERules;
const roster = [{ id: 'p0', name: 'You', isAI: false }, { id: 'p1', name: 'Vex', isAI: true, aiLevel: 'medium' }];
const snapshot = (state) => ({ sessionId: 'series-test', humanId: 'p0', mode: 'series', humanDraws: 0, state: R.serialize(state), replay: {}, savedAt: 5 });

function finish(series, winner, points) {
  const state = R.createGame(handConfig(series), series.seats);
  state.phase = 'finished';
  state.winner = winner;
  state.scores = { winner, total: points, breakdown: [], reason: 'empty-hand' };
  return saveSeriesHand(series, state, snapshot(state));
}

test('a threshold reached before the twist still requires hand two, and a tie proceeds to hand three', () => {
  const first = createSeries('series-demo', roster, 60);
  const afterOne = finish(first, 'p0', 70);
  assert.equal(afterOne.phase, 'between');
  assert.equal(afterOne.winner, null);
  assert.deepEqual(afterOne.scores, { p0: 70, p1: 0 });
  assert.equal(finish(afterOne, 'p0', 70), afterOne, 'duplicate result cannot score twice');

  const second = nextSeriesHand(afterOne);
  assert.equal(handConfig(second).stacking, true);
  const afterTwo = finish(second, 'p1', 70);
  assert.deepEqual(afterTwo.scores, { p0: 70, p1: 70 });
  assert.equal(afterTwo.phase, 'between');
  const third = nextSeriesHand(afterTwo);
  assert.equal(handConfig(third).stacking, false);
  assert.equal(handConfig(first).stacking, false);
  assert.equal(new Set([first, second, third].map((series) => handConfig(series).seed)).size, 3);
  const complete = finish(third, 'p1', 12);
  assert.equal(complete.phase, 'complete');
  assert.equal(complete.winner, 'p1');
  assert.equal(nextSeriesHand(complete), complete);
});

test('a serialized active hand preserves player order, score, turn and deal after restart', () => {
  const fromFirst = finish(createSeries('series-restart', roster, 100), 'p1', 27);
  const second = nextSeriesHand(fromFirst);
  const initial = R.createGame(handConfig(second), second.seats);
  const saved = saveSeriesHand(second, initial, snapshot(initial));
  const resumed = restoreSeries(JSON.parse(JSON.stringify(saved)), R.deserialize);
  assert.ok(resumed);
  assert.deepEqual(resumed.scores, { p0: 0, p1: 27 });
  assert.equal(resumed.hand, 2);
  assert.deepEqual(resumed.seats, roster);
  const state = R.deserialize(resumed.snapshot.state);
  assert.deepEqual(state.players, initial.players);
  assert.deepEqual(state.drawPile, initial.drawPile);
  assert.equal(state.currentPlayer, initial.currentPlayer);
  assert.equal(state.config.stacking, true);
  assert.equal(resumed.snapshot.replay, null);
  assert.deepEqual(restoreSeries(JSON.parse(JSON.stringify(fromFirst)), R.deserialize), fromFirst);
  assert.equal(restoreSeries({ ...saved, hand: 3 }, R.deserialize), null, 'reject a snapshot from another hand');
  const reversed = { ...saved, seats: [...roster].reverse() };
  assert.equal(restoreSeries(reversed, R.deserialize), null, 'reject changed seat order');
});

test('new sessions with the same series and hand produce identical actual deals', () => {
  const series = createSeries('series-reproducible', roster, 100);
  const a = R.createGame(handConfig(series), series.seats);
  const b = R.createGame(handConfig(series), series.seats);
  assert.deepEqual(a.players, b.players);
  assert.deepEqual(a.drawPile, b.drawPile);
  assert.deepEqual(a.discardPile, b.discardPile);
});
