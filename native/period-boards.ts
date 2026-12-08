import type { JsonValue } from "starhermit:engine";
import { storage } from "starhermit:storage";
import { leaderboards, player } from "starhermit:platform";
import { Content, type Command, type SessionInstance } from "./classic.ts";
import { nowMs } from "./platform.ts";

export type BoardKey = "high-score" | "daily-score" | "weekly-score";
export const BOARD_KEYS: readonly BoardKey[] = ["high-score", "daily-score", "weekly-score"];
export interface ScoreRow { id: string; name: string; score: number; rank: number }
export interface ScoreView { rows: ScoreRow[]; device: boolean }
interface ReplayMove { type: Command["type"]; cardId?: string; color?: string; target?: string }
export interface PeriodProof { board: Exclude<BoardKey, "high-score">; period: string; moves: ReplayMove[] }
interface LocalScore { board: BoardKey; period: string; id: string; name: string; score: number }
const LOCAL_KEY = "eights.scores.v1";

export function boardPeriod(board: BoardKey): string {
  if (board === "daily-score") return Content.utcDate(nowMs());
  if (board === "weekly-score") return Content.weeklyForTime(nowMs()).date;
  return "";
}

function storedScores(): LocalScore[] {
  try {
    const rows = storage.getJson(LOCAL_KEY) as unknown;
    return Array.isArray(rows) ? rows.filter(row => !!row && BOARD_KEYS.includes(row.board)
      && typeof row.id === "string" && typeof row.period === "string" && typeof row.name === "string" && Number.isFinite(row.score)) : [];
  } catch { return []; }
}

export function keepScore(board: BoardKey, period: string, score: number, guest: string): void {
  const account = player();
  const id = account?.userId ?? "guest";
  const all = storedScores();
  const prev = all.find(row => row.board === board && row.period === period && row.id === id);
  if (prev && prev.score >= score) return;
  const rows = [{ board, period, name: account?.displayName ?? guest, id, score },
    ...all.filter(row => row !== prev && (row.board === "high-score" || row.period === boardPeriod(row.board)))].slice(0, 160);
  try { storage.setJson(LOCAL_KEY, rows as unknown as JsonValue); } catch { /* retain earlier results on full storage */ }
}

export async function getScores(board: BoardKey): Promise<ScoreView> {
  const period = boardPeriod(board);
  try {
    const definition = (await leaderboards.list()).find(entry => entry.key === board);
    if (definition) {
      const { items } = await leaderboards.entries(definition.id, { pageSize: 20 });
      const cutoff = period ? Date.parse(period + "T00:00:00Z") : 0;
      return { device: false, rows: items.filter(item => item.submittedAt >= cutoff)
        .map(item => ({ id: item.userId, name: item.displayName || item.username, rank: item.rank, score: item.score })) };
    }
  } catch { /* keep the board usable offline and before hosted provisioning */ }
  const scores = storedScores().filter(row => row.board === board && row.period === period).sort((a, b) => b.score - a.score);
  return { device: true, rows: scores.slice(0, 20).map((row, index) => ({ ...row, rank: index + 1 })) };
}

export function periodProof(session: SessionInstance, board: PeriodProof["board"], period: string): PeriodProof | null {
  const replay = session.replay as { commands?: Command[] } | null;
  if (!Array.isArray(replay?.commands) || !replay.commands.length || period !== boardPeriod(board)) return null;
  const moves = replay.commands.filter(move => move.player === session.humanId).map(move => ({
    type: move.type,
    ...(move.cardId ? { cardId: move.cardId } : {}),
    ...(move.color ? { color: move.color } : {}),
    ...(move.target ? { target: move.target } : {}),
  }));
  return moves.length && moves.length <= 120 ? { board, period, moves } : null;
}
