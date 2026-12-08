/* One referee for every player in a shared Color Eights hand. Match seeds and
 * unplayed cards stay inside the authoritative session. */
(function (root) {
  'use strict';

  var R = root.CERules;
  var SCORES = root.game;
  var TURN_SEC = 35;
  var ROOM_SEATS = 4;
  var BOT_NAMES = ['Vex', 'Mira', 'Tallo'];
  var ALLOWED = ['play', 'draw', 'chooseColor', 'chooseSwap', 'callLast', 'resign'];

  function modeFor(ctx) {
    if (ctx.room) return ctx.room.metadata && ctx.room.metadata.colorEights === true ? 'friends' : null;
    if (ctx.matchmaking) return ctx.matchmaking.queue === 'duel' ? 'open' : null;
    if ((ctx.players || []).length === 2 && ctx.players.every(function (entry) { return !entry.ai; })) return 'friends';
    return null;
  }

  function humans(ctx) {
    var listed = (ctx.players || []).filter(function (entry) { return !entry.ai && typeof entry.id === 'string' && !!entry.id; });
    if (!ctx.room || !Array.isArray(ctx.room.roster)) return listed;
    return ctx.room.roster.filter(function (seat) { return !!seat.userId && !seat.ai; })
      .sort(function (a, b) { return a.team - b.team || a.slot - b.slot; })
      .map(function (seat) { return listed.find(function (entry) { return entry.id === seat.userId; }); })
      .filter(Boolean);
  }

  function buildMatch(ctx, mode) {
    var people = humans(ctx);
    if (!people.length || people.length > ROOM_SEATS || (mode === 'open' && people.length > 2)
      || people.some(function (entry, index) { return people.findIndex(function (other) { return other.id === entry.id; }) !== index; })) {
      return { ok: false, error: 'This card table has an invalid roster.' };
    }
    var players = people.map(function (entry) {
      return { id: entry.id, name: String(entry.displayName || entry.name || 'Player').slice(0, 48), isAI: false };
    });
    var bots = ROOM_SEATS - players.length;
    for (var i = 0; i < bots; i++) players.push({ id: 'color-eights-bot-' + (i + 1), name: BOT_NAMES[i], isAI: true, aiLevel: 'medium' });
    var options = ctx.room && ctx.room.metadata || {};
    var config = {
      playerCount: ROOM_SEATS, moveLimit: 120, turnTimerSec: TURN_SEC,
      seed: 'table:' + (Math.floor(ctx.random * 4294967296) >>> 0) + ':' + ctx.sessionId,
      stacking: options.stacking === true,
      drawToMatch: options.drawToMatch === true,
      swapHands: options.swapHands === true,
      callLast: options.callLast === true,
      teams: options.teams === true,
    };
    var table = {
      kind: 'color-eights-online', mode: mode, people: people.map(function (entry) { return entry.id; }),
      state: R.createGame(config, players), commands: [], revision: 0,
      botAt: null, deadline: null, draws: {},
    };
    rebuildTiming(table, ctx, false);
    return changed(table, []);
  }

  function usingBot(player, ctx) {
    return player.isAI || !player.connected || !!(ctx.presence && ctx.presence[player.id] && ctx.presence[player.id].left);
  }

  function actionPlayer(state, ctx) {
    var caller = state.pendingLastCall && state.players[state.pendingLastCall.player];
    if (caller && usingBot(caller, ctx)) return caller;
    var decision = state.pendingColorChoice || state.pendingSwapChoice;
    return state.players[decision ? decision.player : state.currentPlayer];
  }

  function rebuildTiming(table, ctx, preserveDeadline) {
    var state = table.state;
    if (state.phase === 'finished') { table.botAt = null; table.deadline = null; return; }
    var actor = actionPlayer(state, ctx);
    if (usingBot(actor, ctx)) {
      var call = state.pendingLastCall && state.players[state.pendingLastCall.player];
      var delay = call ? call.id === actor.id ? 500 : 4500 : 900;
      table.botAt = ctx.now + delay;
      table.deadline = null;
    } else {
      table.botAt = null;
      if (!preserveDeadline || table.deadline === null) table.deadline = ctx.now + TURN_SEC * 1000;
    }
  }

  function hiddenCards(cards, prefix) {
    return cards.map(function (_card, index) { return { id: prefix + index, kind: 'number', color: null, rank: null }; });
  }

  function visibleState(state, viewer) {
    var out = Object.assign({}, state, {
      config: Object.assign({}, state.config, { seed: 'online' }),
      drawPile: hiddenCards(state.drawPile, 'stock-'),
      players: state.players.map(function (p, index) {
        return p.id === viewer || state.phase === 'finished' ? p : Object.assign({}, p, { hand: hiddenCards(p.hand, 'seat-' + index + '-') });
      }),
    });
    delete out.rng;
    delete out.decorStream;
    if (state.pendingDrawnPlay && state.players[state.pendingDrawnPlay.player]?.id !== viewer) out.pendingDrawnPlay = null;
    return out;
  }

  function visibleEvents(events, who) {
    return events.map(function (event) {
      if (event.player === who || (event.ev !== 'cardDrawn' && event.ev !== 'drew')) return event;
      var out = Object.assign({}, event);
      delete out.cardId;
      delete out.playableId;
      return out;
    });
  }

  function cardTableMessage(table, recipient, events) {
    return { to: [recipient], data: {
      type: 'color-table', mode: table.mode, viewer: recipient, revision: table.revision,
      state: visibleState(table.state, recipient), events: visibleEvents(events || [], recipient),
      commands: table.commands.slice(), deadline: table.deadline, humanDraws: table.draws[recipient] || 0,
    } };
  }

  function changed(table, events) {
    var st = table.state;
    var active = st.players[(st.pendingColorChoice || st.pendingSwapChoice || {}).player ?? st.currentPlayer];
    table.summary = { status: st.phase, turnPlayerId: st.phase === 'active' && !active.isAI ? active.id : null,
      deadline: table.deadline, moveCount: table.revision };
    var out = { ok: true, sessionState: table, broadcast: table.people.map(function (id) { return cardTableMessage(table, id, events); }) };
    if (st.phase === 'finished') out.result = { kind: 'color-eights-hand', reason: st.terminalReason, winners: R.winnersFor(st), score: st.scores.total };
    return out;
  }

  function move(table, ctx, input, actor, timeout) {
    var cmd = Object.assign({}, input, { id: 'shared-' + (table.revision + 1), player: actor });
    var outcome = R.applyCommand(table.state, cmd);
    if (outcome.error) return { ok: false, error: outcome.reason };
    table.state = outcome.state;
    table.commands.push(cmd);
    table.revision++;
    if (cmd.type === 'draw') table.draws[actor] = (table.draws[actor] || 0) + 1;
    rebuildTiming(table, ctx, cmd.type === 'callLast');
    var events = timeout ? [{ ev: 'turnTimeout', player: actor }].concat(outcome.events) : outcome.events;
    return changed(table, events);
  }

  function timedMove(table, ctx) {
    var st = table.state;
    if (st.phase === 'finished') return null;
    var player = actionPlayer(st, ctx);
    var bot = usingBot(player, ctx);
    if (bot ? table.botAt !== null && ctx.now < table.botAt : table.deadline === null || ctx.now < table.deadline) return null;
    var action = !bot && !st.pendingColorChoice && !st.pendingSwapChoice ? { type: 'draw' } : R.aiChoose(st, player.id, player.aiLevel);
    if (!action) return null;
    // aiChoose can return extra presentation fields; only replay a command's own fields.
    return move(table, ctx, cleanCommand(action), player.id, !bot);
  }

  function cleanCommand(raw) {
    if (!raw || typeof raw !== 'object' || ALLOWED.indexOf(raw.type) < 0) return null;
    var cmd = { type: raw.type };
    if (raw.type === 'play') {
      if (typeof raw.cardId !== 'string' || !/^c[0-9]{1,3}$/.test(raw.cardId)) return null;
      cmd.cardId = raw.cardId;
    }
    if (raw.type === 'chooseColor' || (raw.type === 'play' && raw.color != null)) {
      if (R.COLORS.indexOf(raw.color) < 0) return null;
      cmd.color = raw.color;
    }
    if (raw.type === 'chooseSwap' || (raw.type === 'play' && raw.target != null)) {
      if (typeof raw.target !== 'string' || raw.target.length > 64) return null;
      cmd.target = raw.target;
    }
    return cmd;
  }

  function playOnline(ctx, table) {
    var from = ctx.message && ctx.message.from;
    if (table.people.indexOf(from) < 0) return { ok: false, error: 'You are not seated at this card table.' };
    var data = ctx.message.data || {};
    var timed = timedMove(table, ctx);
    if (timed) return timed;
    if (data.type === 'color-sync' || (data.type === 'color-command' && data.revision !== table.revision)) {
      return { ok: true, broadcast: [cardTableMessage(table, from)] };
    }
    if (data.type !== 'color-command') return { ok: false, error: 'Unknown command' };
    var cmd = cleanCommand(data.command);
    if (!cmd) return { ok: false, error: 'Invalid card-table command.' };
    if (!table.state.players.find(function (entry) { return entry.id === from; }).connected) return { ok: false, error: 'This seat has left the hand.' };
    return move(table, ctx, cmd, from, false);
  }

  root.game = {
    persistent: true,
    tickRateHz: 4,
    queues: [{ key: 'duel', teams: 2, teamSize: 1 }],
    createSession: function (ctx) {
      var mode = modeFor(ctx);
      if (mode) return buildMatch(ctx, mode);
      if (ctx.room || ctx.matchmaking) return { ok: false, error: 'Unknown Color Eights table.' };
      return SCORES.createSession(ctx);
    },
    onPlayerMessage: function (ctx) {
      var table = ctx.sessionState;
      return table && table.kind === 'color-eights-online' ? playOnline(ctx, table) : SCORES.onPlayerMessage(ctx);
    },
    onTick: function (ctx) {
      var table = ctx.sessionState;
      return table && table.kind === 'color-eights-online' ? timedMove(table, ctx) || { ok: true } : { ok: true };
    },
  };
})(globalThis);
