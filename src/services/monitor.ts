import type { Config } from "../config";
import { emitMetric, errInfo, log } from "../log";
import type { RailProvider } from "../providers/types";
import type { WeatherProvider } from "../providers/weather";
import type { Db } from "../store/db";
import { deleteJourney, listJourneys, putJourney, releaseLease } from "../store/repos";
import { HOUR_MS, istDate, addDays } from "../time";
import type { Journey } from "../types";
import { advise, makeCtx, ValidationError, type Advice, type ConnectionView } from "./advisor";
import { bodyFor, subjectFor, type MessageKind } from "./messages";
import type { Notifier } from "./notifier";
import { DataUnavailableError, SignalLoader } from "./signals";

const RE_ALERT_MS = 3 * HOUR_MS;
const ALERT_P = 0.3; // "risky" and above
const CLEAR_P = 0.15;
const JUMP_P = 0.15;

export interface MonitorDeps {
  db: Db;
  cfg: Config;
  rail: RailProvider | null;
  weather: WeatherProvider;
  notifier: Notifier;
  now: number;
}

export interface MonitorResult {
  checked: number;
  sent: number;
  expired: number;
  failed: number;
}

export interface PlannedMessage {
  kind: MessageKind;
  conn?: ConnectionView;
  key?: string;
  /** Recorded in the journey's state but not e-mailed: a briefing sent in the same run already covers it. */
  silent?: boolean;
}

/** Decide what to send for one journey given a fresh assessment. Pure, so it can be unit tested. */
export function decideMessages(j: Journey, advice: Advice, now: number): PlannedMessage[] {
  const perConn: PlannedMessage[] = [];
  const hoursToGo = (j.firstDepartureMs - now) / HOUR_MS;
  const todayIstHour = new Date(now + 330 * 60_000).getUTCHours();

  for (const c of advice.connections) {
    const prev = j.state.alerts[String(c.index)];
    const key = `${c.risk.class}|${c.recommendation ? c.recommendation.train : "-"}`;
    if (c.risk.pMiss >= ALERT_P) {
      const changed = !prev || prev.key !== key || Math.abs(prev.pMiss - c.risk.pMiss) >= JUMP_P;
      const escalated = prev && c.risk.class === "likely-miss" && !prev.key.startsWith("likely-miss");
      if (!prev || (changed && (now - prev.at >= RE_ALERT_MS || escalated))) perConn.push({ kind: "alert", conn: c, key });
    } else if (prev && c.risk.pMiss < CLEAR_P) {
      perConn.push({ kind: "clear", conn: c, key: "clear" });
    }
  }
  const eveDay = addDays(istDate(now), 1);
  const eveDue = !j.state.sentEve && istDate(j.firstDepartureMs) === eveDay && todayIstHour >= 18 && todayIstHour < 22;
  const leaveDue = !j.state.sentLeave && hoursToGo <= 6 && hoursToGo >= 1.5;
  if (!eveDue && !leaveDue) return perConn;

  // One e-mail per run, not two or three: the briefing lists every connection with its current risk, so
  // alerts and all-clears due now ride along silently (their state is still recorded, so they do not repeat).
  // If both briefings are due (a departure just after midnight), the leave-home one wins.
  const out: PlannedMessage[] = [{ kind: leaveDue ? "leave" : "eve" }];
  if (leaveDue && eveDue) out.push({ kind: "eve", silent: true });
  for (const m of perConn) out.push({ ...m, silent: true });
  return out;
}

function applyState(j: Journey, m: PlannedMessage, now: number) {
  if (m.kind === "alert" && m.conn) j.state.alerts[String(m.conn.index)] = { at: now, key: m.key!, pMiss: m.conn.risk.pMiss };
  else if (m.kind === "clear" && m.conn) delete j.state.alerts[String(m.conn.index)];
  else if (m.kind === "eve") j.state.sentEve = true;
  else if (m.kind === "leave") j.state.sentLeave = true;
}

export async function runMonitor(d: MonitorDeps): Promise<MonitorResult> {
  const { db, now } = d;
  const res: MonitorResult = { checked: 0, sent: 0, expired: 0, failed: 0 };
  if (!(await db.lease("monitor", 8 * 60_000, now))) {
    log.info("monitor already running; skipping");
    return res;
  }
  try {
    await checkAll(d, res);
  } finally {
    // Free the lock as soon as the run ends (it only exists to stop overlapping runs), so a manual run
    // right after a scheduled one is not silently skipped.
    await releaseLease(db, "monitor");
  }
  emitMetric("MonitorChecked", res.checked);
  emitMetric("AlertsSent", res.sent);
  log.info("monitor done", { ...res });
  return res;
}

async function checkAll(d: MonitorDeps, res: MonitorResult) {
  const { db, cfg, now } = d;
  for (const j of await listJourneys(db)) {
    if (j.expiresAt <= now) {
      if (j.subscriptionArn) await d.notifier.unsubscribe(j.subscriptionArn);
      await deleteJourney(db, j.id);
      res.expired++;
      continue;
    }
    // Only assess journeys that are close enough for the forecast to mean something.
    if ((j.firstDepartureMs - now) / HOUR_MS > 72) continue;
    try {
      const loader = new SignalLoader(db, d.rail, d.weather, now);
      const ctx = await makeCtx(db, cfg, d.rail, loader, now, { logPredictions: true, alternatives: true });
      const advice = await advise(ctx, { legs: j.legs, minTransferMin: j.minTransferMin });
      res.checked++;
      const msgs = decideMessages(j, advice, now);
      for (const m of msgs) {
        if (!m.silent) {
          const subject = subjectFor(m.kind, m.conn ?? null, advice);
          const body = bodyFor(m.kind, advice, m.kind === "alert" || m.kind === "clear" ? m.conn : undefined);
          await d.notifier.publish(j.id, subject, body);
          res.sent++;
        }
        applyState(j, m, now);
        // Save after every e-mail: if a later send fails, the next run must not repeat the ones that went out.
        if (!m.silent) await putJourney(db, j);
      }
      j.state.lastCheckedAt = now;
      await putJourney(db, j);
    } catch (e) {
      if (e instanceof ValidationError) {
        log.warn("journey no longer valid", { id: j.id, message: e.message });
      } else if (e instanceof DataUnavailableError) {
        log.warn("journey skipped: data unavailable", { id: j.id });
      } else {
        res.failed++;
        log.error("monitor failed for journey", { id: j.id, ...errInfo(e) });
      }
    }
  }
}
