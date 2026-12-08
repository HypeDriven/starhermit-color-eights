// A series owns one ordered roster and a single persisted hand boundary.
// The card rules still referee each hand.
import type { Config, PlayerSpec, Snapshot, State } from "./classic.ts";

export const SERIES_TARGETS = [60, 100, 150] as const;
export const TWIST_HAND = 2;
export type SeriesTarget = typeof SERIES_TARGETS[number];

export interface SeriesRecord {
  readonly v: 1;
  readonly seed: string;
  readonly seats: readonly PlayerSpec[];
  readonly target: SeriesTarget;
  readonly hand: number;
  readonly scores: Readonly<Record<string, number>>;
  readonly winner: string | null;
  readonly phase: "playing" | "between" | "complete";
  readonly snapshot: Snapshot | null;
}

export function createSeries(seed: string, seats: readonly PlayerSpec[], target: SeriesTarget): SeriesRecord {
  return {
    v: 1, seed, seats: seats.map((seat) => ({ ...seat })), target, hand: 1,
    scores: Object.fromEntries(seats.map((seat) => [seat.id, 0])), winner: null, phase: "playing", snapshot: null,
  };
}

export function handConfig(series: SeriesRecord): Config {
  return {
    seed: `${series.seed}:hand:${series.hand}`,
    playerCount: series.seats.length,
    stacking: series.hand === TWIST_HAND,
    drawToMatch: false,
    assists: { hint: true, undo: false },
  };
}

export function appliesToHand(series: SeriesRecord, state: State): boolean {
  const cfg = handConfig(series);
  return state.config.seed === cfg.seed && state.config.stacking === cfg.stacking && !state.config.drawToMatch
    && !state.config.teams && !state.config.callLast && !state.config.swapHands
    && state.players.length === series.seats.length
    && state.players.every((player, i) => {
      const seat = series.seats[i]!;
      return player.id === seat.id && player.name === seat.name && player.isAI === seat.isAI
        && player.aiLevel === (seat.aiLevel ?? "medium");
    });
}

export function saveSeriesHand(series: SeriesRecord, state: State, snapshot: Snapshot): SeriesRecord {
  if (series.phase !== "playing" || snapshot.mode !== "series" || snapshot.humanId !== series.seats[0]?.id
    || !appliesToHand(series, state)) return series;
  const saved: Snapshot = { ...snapshot, replay: null };
  if (state.phase === "active") return { ...series, snapshot: saved };

  const winner = state.winner;
  if (!winner || !Object.hasOwn(series.scores, winner) || !state.scores) return series;
  const earned = Math.max(0, Math.floor(state.scores.total));
  if (!Number.isSafeInteger(earned)) return series;
  const scores = { ...series.scores, [winner]: series.scores[winner]! + earned };
  const high = Math.max(...Object.values(scores));
  const leaders = series.seats.filter((seat) => scores[seat.id] === high);
  const champion = series.hand >= TWIST_HAND && high >= series.target && leaders.length === 1 ? leaders[0]!.id : null;
  return { ...series, scores, winner: champion, phase: champion ? "complete" : "between", snapshot: saved };
}

export function nextSeriesHand(series: SeriesRecord): SeriesRecord {
  if (series.phase !== "between") return series;
  return { ...series, hand: series.hand + 1, phase: "playing", snapshot: null };
}

/** Reads a record and rejects a partial or mismatched snapshot. No original
 * single-round save is read here, so older saves keep their existing path. */
export function restoreSeries(value: unknown, deserialize: (text: string) => State): SeriesRecord | null {
  if (!value || typeof value !== "object") return null;
  const record = value as SeriesRecord;
  if (record.v !== 1 || typeof record.seed !== "string" || !/^series-[a-z0-9]{1,30}$/.test(record.seed)
    || !Number.isSafeInteger(record.hand) || record.hand < 1
    || !SERIES_TARGETS.includes(record.target)
    || !["playing", "between", "complete"].includes(record.phase)
    || !Array.isArray(record.seats) || record.seats.length < 2 || record.seats.length > 4
    || !record.scores || typeof record.scores !== "object"
    || Object.keys(record.scores).length !== record.seats.length) return null;

  for (let i = 0; i < record.seats.length; i++) {
    const seat = record.seats[i];
    if (!seat || seat.id !== `p${i}` || typeof seat.name !== "string" || !seat.name || seat.name.length > 32
      || seat.isAI !== (i !== 0) || (seat.aiLevel && !["easy", "medium", "hard"].includes(seat.aiLevel))
      || !Number.isSafeInteger(record.scores[seat.id]) || record.scores[seat.id]! < 0) return null;
  }
  if ((record.phase === "complete") !== !!record.winner
    || (record.winner && !Object.hasOwn(record.scores, record.winner))) return null;

  if (record.snapshot) {
    const snap = record.snapshot;
    if (snap.mode !== "series" || snap.humanId !== record.seats[0]!.id || typeof snap.sessionId !== "string"
      || typeof snap.state !== "string" || snap.state.length > 120 * 1024) return null;
    try {
      const state = deserialize(snap.state);
      const expectedPhase = record.phase === "playing" ? "active" : "finished";
      if (state.phase !== expectedPhase || !appliesToHand(record, state)) return null;
    } catch { return null; }
  } else if (record.phase !== "playing") return null;
  return record;
}
