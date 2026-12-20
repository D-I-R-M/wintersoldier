import { gzipSync } from "node:zlib";
import type { Deps } from "../context";
import { errInfo, log } from "../log";
import { isNotFound } from "../providers/errors";
import type { Db } from "../store/db";
import { cacheGet, cachePut, getStationList, putStationList } from "../store/repos";
import { DAY_MS, HOUR_MS, istMidnight, MIN_MS, parseHHmm } from "../time";
import type { TrainBetweenEntry } from "../types";
import { BudgetExceededError } from "./governor";
import { DataUnavailableError } from "./signals";

export class StationNotFoundError extends Error {
  constructor(from: string, to: string) {
    super(`Station ${from} or ${to} is not known to the railway data provider`);
    this.name = "StationNotFoundError";
  }
}

/**
 * "Find trains by station": the station list for name search in the page, and the direct trains between two
 * stations on a day. Both are cache-first so they cost the provider almost nothing: the station list is one
 * request a month, a between-search one request per From/To/date every 6 hours (shared with the alternatives
 * search in the advisor, which uses the same cache key).
 */

const STATIONS_MAX_AGE_MS = 30 * DAY_MS;
const BETWEEN_TTL_MS = 6 * HOUR_MS;

/** Per warm Lambda container (and per database, so tests stay independent). */
const memo = new WeakMap<Db, { gz: Buffer; count: number; at: number }>();

export async function stationListGz(deps: Deps): Promise<{ gz: Buffer; count: number } | null> {
  const now = deps.now();
  const m = memo.get(deps.db);
  if (m && now - m.at < 6 * HOUR_MS) return m;
  const stored = await getStationList(deps.db);
  if (stored && now - stored.fetchedAt < STATIONS_MAX_AGE_MS) {
    memo.set(deps.db, { gz: stored.gz, count: stored.count, at: now });
    return stored;
  }
  // Missing or a month old: refresh from the provider, keeping the old copy if that fails.
  const rail = await deps.budgetedRail("ondemand", now);
  if (rail) {
    try {
      const list = await rail.stations();
      if (list.length > 100) {
        const gz = gzipSync(Buffer.from(JSON.stringify(list)));
        await putStationList(deps.db, gz, list.length, now);
        memo.set(deps.db, { gz, count: list.length, at: now });
        log.info("station list refreshed", { count: list.length, bytes: gz.length });
        return { gz, count: list.length };
      }
      log.warn("station list looked incomplete; keeping the stored copy", { count: list.length });
    } catch (e) {
      log.warn("station list refresh failed", errInfo(e));
    }
  }
  if (!stored) return null;
  // Serve the old copy; try the refresh again in 15 minutes rather than on every request.
  memo.set(deps.db, { gz: stored.gz, count: stored.count, at: now - 6 * HOUR_MS + 15 * MIN_MS });
  return { gz: stored.gz, count: stored.count };
}

export interface BetweenTrainView {
  number: string;
  name: string;
  type: string;
  runDays: string[];
  depTime: string;
  arrTime: string;
  /** Days after boarding that it arrives (0 = same day). */
  arrDayOffset: number;
  durationMin: number;
  depMs: number;
  arrMs: number;
}

/** Direct trains `from` -> `to` boarding on `date` (YYYY-MM-DD, the day the train is at `from`), by departure. */
export async function trainsBetween(deps: Deps, from: string, to: string, date: string): Promise<BetweenTrainView[]> {
  const now = deps.now();
  const key = `btw#${from}#${to}#${date}`; // same key as the advisor's alternatives search
  let list = await cacheGet<TrainBetweenEntry[]>(deps.db, key);
  if (!list) {
    const rail = await deps.budgetedRail("ondemand", now);
    if (!rail) throw new DataUnavailableError("No railway data provider is configured");
    try {
      list = await rail.between(from, to, date);
    } catch (e) {
      if (isNotFound(e)) throw new StationNotFoundError(from, to); // provider: STATION_NOT_FOUND
      if (e instanceof BudgetExceededError) {
        throw new DataUnavailableError("Today's allowance of live data requests is used up. Try again tomorrow, or enter the train number.");
      }
      throw e;
    }
    await cachePut(deps.db, key, list, BETWEEN_TTL_MS, now);
  }
  const day0 = istMidnight(date);
  return list
    .map((t) => {
      const offset = Math.max(0, t.arrDay - t.depDay);
      const depMs = day0 + parseHHmm(t.depTime) * MIN_MS;
      const arrMs = day0 + offset * DAY_MS + parseHHmm(t.arrTime) * MIN_MS;
      return {
        number: t.trainNumber,
        name: t.trainName,
        type: t.trainType,
        runDays: t.runDays,
        depTime: t.depTime.slice(0, 5),
        arrTime: t.arrTime.slice(0, 5),
        arrDayOffset: offset,
        durationMin: t.durationMin || Math.round((arrMs - depMs) / MIN_MS),
        depMs,
        arrMs,
      };
    })
    .sort((a, b) => a.depMs - b.depMs);
}
