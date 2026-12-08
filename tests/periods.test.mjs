import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { platformSource } from '../tools/build-platform.mjs';

const context = {};
runInNewContext(platformSource(), context);
runInNewContext(readFileSync(new URL('../js/session.js', import.meta.url), 'utf8'), context);

const { CEContent: content, CERules: rules, CESession: sessions, game } = context;
const DAY = 86_400_000;
const MONDAY = Date.UTC(2026, 10, 30);

function clientReplay(period) {
  let pending;
  const session = sessions.createSession({
    config: period.config,
    scheduler: callback => (pending = callback),
    canceler: () => { pending = undefined; },
  });
  session.resume();
  while (!session.finished && session.state.turnNumber < 240) {
    if (pending) {
      const run = pending;
      pending = undefined;
      run();
    } else {
      const move = rules.aiChoose(session.state, 'p0', 'hard');
      const result = session.dispatch({ ...move, player: 'p0' });
      assert.ok(result.ok, result.reason);
    }
  }
  const moves = session.replay.commands.filter(move => move.player === 'p0')
    .map(({ type, cardId, color, target }) => ({ type, cardId, color, target }));
  if (!session.finished || !rules.winnersFor(session.state).includes('p0') || !moves.length || moves.length > 120) return null;
  return { proof: { period: period.date, moves }, score: session.state.scores.total };
}

function winningReplay(periodFor, interval) {
  for (let offset = 0; offset < 48; offset++) {
    const now = MONDAY + offset * interval;
    const winner = clientReplay(periodFor(now));
    if (winner) return { now, ...winner };
  }
  assert.fail('No deterministic winning replay found');
}

function submit(now, evidence, scores) {
  return game.onPlayerMessage({
    now,
    sessionState: game.createSession({ now }).sessionState,
    message: { from: 'player', data: { type: 'result', evidence, scores } },
  });
}

test('UTC calendar boundaries and all four weekly rule rotations', () => {
  assert.equal(content.utcDate(Date.UTC(2028, 1, 29, 23, 59, 59)), '2028-02-29');
  assert.equal(content.utcDate(Date.UTC(2028, 2, 1)), '2028-03-01');
  assert.equal(content.weeklyForTime(MONDAY - 1).date, '2026-11-23');
  assert.equal(content.weeklyForTime(MONDAY + 7 * DAY - 1).date, '2026-11-30');
  assert.equal(content.weeklyForTime(MONDAY + 7 * DAY).date, '2026-12-07');
  const periods = Array.from({ length: 4 }, (_, index) => content.weeklyForTime(MONDAY + index * 7 * DAY));
  const ruleKeys = ['stacking', 'drawToMatch', 'swapHands', 'teams'];
  assert.equal(new Set(periods.map(period => period.config.seed)).size, 4);
  for (const { variant, config } of periods) {
    assert.deepEqual(ruleKeys.filter(key => config[key]), [ruleKeys[variant]]);
    assert.equal(config.playerCount, config.teams ? 4 : 3);
    assert.equal(config.assists.hint, false);
    assert.equal(config.assists.undo, false);
  }
});

for (const [board, interval, periodFor] of [
  ['daily-score', DAY, now => content.dailyForDate(content.utcDate(now))],
  ['weekly-score', 7 * DAY, now => content.weeklyForTime(now)],
]) {
  test(`${board} verifies the live client replay against the platform clock and exact total`, () => {
    const { now, proof, score } = winningReplay(periodFor, interval);
    const scores = { [board]: score, 'high-score': score };
    assert.equal(submit(now + interval - 1, proof, scores).scores[board].player, score);
    assert.equal(submit(now + interval, proof, scores).ok, false);
    assert.equal(submit(now, null, scores).ok, false);
    assert.equal(submit(now, proof, { [board]: score + 1 }).ok, false);
    assert.equal(submit(now, proof, { ...scores, 'high-score': score + 1 }).ok, false);
    assert.equal(submit(now, proof, { ...scores, 'extra-board': score }).ok, false);
    assert.equal(submit(now, { ...proof, moves: proof.moves.slice(1) }, scores).ok, false);
    assert.equal(submit(now, { ...proof, moves: [...proof.moves, { type: 'draw' }] }, scores).ok, false);
    assert.equal(submit(now, { ...proof, moves: [{ type: 'play', cardId: 'impossible' }, ...proof.moves.slice(1)] }, scores).ok, false);
  });
}
