import { files, type JsonValue } from "starhermit:engine";
import { player } from "starhermit:platform";
import { storage } from "starhermit:storage";
import type { SessionInstance } from "./classic.ts";

export interface OpponentRound {
  id: string;
  date: number;
  outcome: "won" | "lost" | "other-won";
  pointsAgainst: number;
}
export interface OpponentHistory {
  key: string;
  name: string;
  games: number;
  pointsAgainst: number;
  recent: OpponentRound[];
}
interface HistoryBook {
  opponents: OpponentHistory[];
  recorded: string[];
}

const RECENT_LIMIT = 20;
const OPPONENT_LIMIT = 160;
const RECORDED_LIMIT = 512;

function key(): string { return `eights.opponents.${player()?.userId ?? "guest"}`; }

function load(): HistoryBook {
  try {
    const raw = storage.getJson(key()) as unknown as Partial<HistoryBook> | null;
    return {
      opponents: Array.isArray(raw?.opponents) ? raw.opponents.filter(row => !!row && typeof row.key === "string"
        && typeof row.name === "string" && Number.isFinite(row.games) && Number.isFinite(row.pointsAgainst) && Array.isArray(row.recent))
        .slice(0, OPPONENT_LIMIT).map(row => ({ ...row, recent: row.recent.filter(round => !!round && typeof round.id === "string"
          && Number.isFinite(round.date) && Number.isFinite(round.pointsAgainst)
          && (round.outcome === "won" || round.outcome === "lost" || round.outcome === "other-won")).slice(0, RECENT_LIMIT) })) : [],
      recorded: Array.isArray(raw?.recorded) ? raw.recorded.filter(id => typeof id === "string").slice(0, RECORDED_LIMIT) : [],
    };
  } catch { return { opponents: [], recorded: [] }; }
}

export function opponentHistory(): OpponentHistory[] { return load().opponents; }

export function recordOpponentHistory(session: SessionInstance, date: number): void {
  const s = session.state;
  if (s.phase !== "finished" || !s.scores || session.mode === "learn") return;
  const self = s.players.findIndex(p => p.id === session.humanId);
  if (self < 0) return;
  const book = load();
  if (book.recorded.includes(session.id)) return;
  const winners = s.scores.winners ?? [s.scores.winner];
  const humanWon = winners.includes(session.humanId);
  const paid = s.scores.breakdown.find(seat => seat.player === session.humanId)?.handValue ?? 0;
  const entries = new Map(book.opponents.map(entry => [entry.key, entry]));
  const touched: OpponentHistory[] = [];
  for (const [seat, opponent] of s.players.entries()) {
    if (seat === self || s.config.teams && seat % 2 === self % 2) continue;
    const id = opponent.isAI ? `bot:${opponent.name}` : `player:${opponent.id}`;
    const entry = entries.get(id) ?? { key: id, name: opponent.name, games: 0, pointsAgainst: 0, recent: [] };
    const result: OpponentRound["outcome"] = humanWon ? "won" : winners.includes(opponent.id) ? "lost" : "other-won";
    const points = result === "lost" ? paid : 0;
    touched.push({
      ...entry,
      name: opponent.name,
      games: entry.games + 1,
      pointsAgainst: entry.pointsAgainst + points,
      recent: [{ id: session.id, date, outcome: result, pointsAgainst: points }, ...entry.recent].slice(0, RECENT_LIMIT),
    });
    entries.delete(id);
  }
  const next: HistoryBook = {
    opponents: [...touched, ...entries.values()].slice(0, OPPONENT_LIMIT),
    recorded: [session.id, ...book.recorded].slice(0, RECORDED_LIMIT),
  };
  try { storage.setJson(key(), next as unknown as JsonValue); } catch { /* a full device still keeps the previous file */ }
}

export function exportOpponentHistory(entry: OpponentHistory): Promise<string | null> {
  const data = { format: "color-eights-opponent-history", version: 1, opponent: entry.name,
    games: entry.games, pointsAgainst: entry.pointsAgainst,
    recent: entry.recent.map(({ date, outcome, pointsAgainst }) => ({ date, outcome, pointsAgainst })) };
  return files.saveAs("color-eights-opponent.json", JSON.stringify(data, null, 2) + "\n", { type: "application/json" });
}
