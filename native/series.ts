import type { JsonValue } from "starhermit:engine";
import { player } from "starhermit:platform";
import { storage } from "starhermit:storage";
import { Rules, type PlayerSpec, type SessionInstance, type State } from "./classic.ts";
import {
  createSeries, nextSeriesHand, restoreSeries, saveSeriesHand, type SeriesRecord, type SeriesTarget,
} from "./series-model.ts";

const SERIES_KEY = "color-eights.series.v1";
let record: SeriesRecord | null | undefined;
let scope: string | null | undefined;
let pendingWrite = false;

export function currentSeries(): SeriesRecord | null {
  const current = player()?.userId ?? null;
  if (current === scope && record !== undefined) return record;
  scope = current;
  pendingWrite = false;
  try { record = restoreSeries(storage.getJson(SERIES_KEY), Rules.deserialize); }
  catch { record = null; }
  return record;
}

function persist(series: SeriesRecord): boolean {
  scope = player()?.userId ?? null;
  record = series;
  try {
    storage.setJson(SERIES_KEY, series as unknown as JsonValue);
    pendingWrite = false;
    return true;
  } catch (error) {
    pendingWrite = true;
    console.warn(`series save: ${String(error)}`);
    return false;
  }
}

export function beginSeries(seed: string, seats: readonly PlayerSpec[], target: SeriesTarget): SeriesRecord {
  const series = createSeries(seed, seats, target);
  persist(series);
  return series;
}

export function advanceSeries(): SeriesRecord | null {
  const series = currentSeries();
  if (!series || series.phase !== "between") return null;
  const next = nextSeriesHand(series);
  persist(next);
  return next;
}

export function checkpointSeries(session: SessionInstance, state: State): boolean {
  const series = currentSeries();
  if (!series || session.mode !== "series") return false;
  const next = saveSeriesHand(series, state, session.snapshot());
  return next === series && !pendingWrite ? true : persist(next);
}
