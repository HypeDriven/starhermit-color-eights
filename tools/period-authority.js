/* Season boards only accept a won current-period hand reconstructed from the
 * trusted date, the standard deal and the human's commands. The referee
 * generates the same opponent commands the native medium AI would make. */
(function (global) {
  'use strict';
  const rules = global.CERules, content = global.CEContent;
  const before = global.game.onPlayerMessage;
  const actions = ['play', 'draw', 'chooseColor', 'chooseSwap'];

  function verify(ctx, data, key) {
    const proof = data.evidence;
    if (!proof || !Array.isArray(proof.moves) || !proof.moves.length || proof.moves.length > 120) return false;
    const period = key === 'daily-score' ? content.dailyForDate(content.utcDate(ctx.now)) : content.weeklyForTime(ctx.now);
    if (proof.period !== period.date) return false;
    const players = rules.defaultPlayers(period.config.playerCount).map((seat) => ({ ...seat, aiLevel: 'medium' }));
    let state = rules.createGame(period.config, players);
    let next = 0, turns = 0;
    while (state.phase === 'active' && turns++ < 240) {
      const pending = state.pendingColorChoice || state.pendingSwapChoice;
      const seat = state.players[pending ? pending.player : state.currentPlayer];
      let command = null;
      if (seat.isAI) {
        command = state.pendingColorChoice ? { type: 'chooseColor', color: rules.bestColorFor(seat) } : rules.aiChoose(state, seat.id, 'medium');
      } else {
        const move = proof.moves[next++];
        if (!move || !actions.includes(move.type)) return false;
        command = { type: move.type, cardId: move.cardId, color: move.color, target: move.target };
      }
      if (!command) return false;
      const result = rules.applyCommand(state, { ...command, id: 'ranked-' + turns, player: seat.id });
      if (result.error) return false;
      state = result.state;
    }
    return state.phase === 'finished' && next === proof.moves.length && rules.winnersFor(state).includes('p0')
      && state.scores.total === data.scores[key];
  }

  global.game.onPlayerMessage = function (ctx) {
    const data = ctx.message.data || {};
    if (data.type !== 'result' || !data.scores || typeof data.scores !== 'object') return before(ctx);
    const keys = ['daily-score', 'weekly-score'].filter((key) => Object.prototype.hasOwnProperty.call(data.scores, key));
    if (!keys.length) return before(ctx);
    const keysMatch = keys.length === 1 && Object.keys(data.scores).every((key) => key === keys[0] || key === 'high-score');
    const sameTotal = !Object.prototype.hasOwnProperty.call(data.scores, 'high-score') || data.scores['high-score'] === data.scores[keys[0]];
    if (!keysMatch || !sameTotal || !verify(ctx, data, keys[0])) return { ok: false, error: 'Invalid ranked replay.' };
    return before(ctx);
  };
})(globalThis);
