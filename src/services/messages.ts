import { fmtDayTime, fmtDuration, fmtTime } from "../time";
import { clampPct, type Advice, type AlternativeView, type ConnectionView } from "./advisor";

const pct = (p: number) => `${clampPct(p)}%`;
const delayText = (m: number) => (m >= 5 ? `~${fmtDuration(m)} late` : m <= -5 ? `~${fmtDuration(m)} early` : "on time");

function altLine(a: AlternativeView, n: number): string {
  return [
    `  ${n}. ${a.train} ${a.trainName}: leaves ${a.boardStation.name} ${fmtDayTime(a.depSchedMs)}`,
    `     catch chance ${pct(a.pCatch)}; reaches ${a.alightStation.name} around ${fmtDayTime(a.arrivalP50Ms)} (80% sure by ${fmtTime(a.arrivalP80Ms)})`,
  ].join("\n");
}

export function connectionBlock(c: ConnectionView): string {
  const lines: string[] = [];
  lines.push(`${c.station.name}: ${c.headline}`);
  lines.push(
    `  ${c.arriving.train} ${c.arriving.trainName} arrives ${fmtDayTime(c.risk.arrivalP50Ms)} (scheduled ${fmtTime(c.arriving.to.schedMs)}, ${delayText(c.arriving.to.delayMin)})`,
  );
  lines.push(
    `  ${c.departing.train} ${c.departing.trainName} departs ${fmtDayTime(c.risk.departureP50Ms)} (scheduled ${fmtTime(c.departing.from.schedMs)})`,
  );
  if (c.reasons.length) {
    lines.push("  Why:");
    for (const r of c.reasons) lines.push(`   - ${r}`);
  }
  if (c.recommendation) {
    lines.push("  What to take instead:");
    lines.push(altLine(c.recommendation, 1));
    const others = c.alternatives.filter((a) => a !== c.recommendation).slice(0, 2);
    others.forEach((a, i) => lines.push(altLine(a, i + 2)));
    lines.push("  Check ticket rules and seat availability before switching; Fog Mode does not check either.");
  } else if (c.risk.class !== "safe" && c.alternatives.length === 0) {
    lines.push("  No better alternative was found in the timetable data we could reach.");
  }
  return lines.join("\n");
}

const FOOT = [
  "",
  "Predictions are estimates built from live running status, delay history and fog forecasts. Trains change.",
  "You are receiving this because you asked Fog Mode to watch this journey. Use the unsubscribe link below to stop.",
].join("\n");

export type MessageKind = "alert" | "clear" | "eve" | "leave";

export function subjectFor(kind: MessageKind, c: ConnectionView | null, advice: Advice): string {
  const clean = (s: string) => s.replace(/[^\x20-\x7e]/g, "").slice(0, 100);
  if (kind === "alert" && c) {
    return clean(`Fog Mode: ${clampPct(c.risk.pMiss)}% risk of missing your ${c.station.name} connection`);
  }
  if (kind === "clear" && c) return clean(`Fog Mode: your ${c.station.name} connection looks safe again`);
  // Briefings can carry an alert that fell due in the same run, so their subject leads with the worst risk.
  const worst = [...advice.connections].sort((a, b) => b.risk.pMiss - a.risk.pMiss)[0];
  const atRisk = worst && (worst.risk.class === "risky" || worst.risk.class === "likely-miss");
  if (kind === "eve") {
    if (atRisk) return clean(`Fog Mode: ${clampPct(worst.risk.pMiss)}% risk of missing your ${worst.station.name} connection tomorrow`);
    return clean(`Fog Mode: tomorrow's journey ${advice.overall === "watch" ? "is tight but should work" : "looks fine"}`);
  }
  if (atRisk) return clean(`Fog Mode: before you leave, ${clampPct(worst.risk.pMiss)}% risk of missing your ${worst.station.name} connection`);
  return clean("Fog Mode: check before you leave home");
}

export function bodyFor(kind: MessageKind, advice: Advice, only?: ConnectionView): string {
  const conns = only ? [only] : advice.connections;
  const intro: Record<MessageKind, string> = {
    alert: "Fog Mode found a connection you are likely to miss.",
    clear: "Update: this connection no longer looks at risk.",
    eve: "Fog Mode briefing for your journey tomorrow.",
    leave: "Last check before you leave home.",
  };
  const parts = [intro[kind], "", ...conns.map(connectionBlock)];
  if (advice.notes.length) parts.push("", "Data notes:", ...advice.notes.map((n) => ` - ${n}`));
  parts.push("", `Overall confidence: ${advice.confidence}.`);
  return parts.join("\n") + FOOT;
}
