import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { z } from "zod";
import type { Deps } from "./context";
import { errInfo, log } from "./log";
import { ProviderError } from "./providers/errors";
import {
  advise,
  makeCtx,
  ValidationError,
  type Advice,
} from "./services/advisor";
import { stationListGz, StationNotFoundError, trainsBetween } from "./services/finder";
import { budgetState } from "./services/governor";
import { DataUnavailableError, SignalLoader, UnknownTrainError } from "./services/signals";
import {
  deleteJourney,
  getCalibration,
  getEval,
  getIngestHealth,
  getJourney,
  listJourneys,
  putJourney,
} from "./store/repos";
import { addDays, HOUR_MS, isDateString, istDate, MIN_MS } from "./time";
import type { Journey, LegInput } from "./types";
import { ASSETS } from "./web/page.generated";

export interface HttpRequest {
  method: string;
  path: string;
  headers: Record<string, string | undefined>; // lower-case keys
  body?: string;
  ip?: string;
}
export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
  /** body is base64 of binary content (used for the gzip-compressed station list) */
  isBase64Encoded?: boolean;
}

const MAX_BODY = 8 * 1024;

const trainNo = z.string().trim().regex(/^[0-9A-Za-z_/-]{1,20}$/, "invalid train number");
const station = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9]{1,8}$/, "invalid station code");
const legSchema = z.object({
  train: trainNo,
  from: station,
  to: station,
  date: z.string().refine(isDateString, "date must be YYYY-MM-DD"),
});
const adviceSchema = z.object({
  legs: z.array(legSchema).min(2).max(4),
  minTransferMin: z.number().int().min(5).max(180).optional(),
});
const journeySchema = adviceSchema.extend({
  email: z.string().trim().toLowerCase().email().max(254),
});

function secHeaders(): Record<string, string> {
  // No inline script or style anywhere: the page is static files, so CSP can be strict.
  const csp = [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
  return {
    "content-security-policy": csp,
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY", // older browsers that ignore frame-ancestors
    "cross-origin-opener-policy": "same-origin",
    "referrer-policy": "no-referrer",
    "permissions-policy": "geolocation=(), camera=(), microphone=()",
    "strict-transport-security": "max-age=63072000; includeSubDomains",
  };
}

function json(status: number, data: unknown, extra: Record<string, string> = {}): HttpResponse {
  return {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...secHeaders(), ...extra },
    body: JSON.stringify(data),
  };
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

function safeEqualHex(a: string, b: string) {
  const x = Buffer.from(a, "hex");
  const y = Buffer.from(b, "hex");
  return x.length === y.length && timingSafeEqual(x, y);
}

function bearer(req: HttpRequest): string | null {
  const h = req.headers["authorization"] ?? "";
  const m = /^Bearer\s+([A-Za-z0-9_-]{20,128})$/.exec(h);
  return m ? m[1]! : null;
}

async function rateLimit(deps: Deps, key: string, limit: number, windowSec: number): Promise<boolean> {
  const now = deps.now();
  const bucket = Math.floor(now / 1000 / windowSec);
  const n = await deps.db.incr(`RL#${key}`, String(bucket), "n", 1, Math.floor(now / 1000) + windowSec * 2);
  return n <= limit;
}

/** First four groups (the /64) of an IPv6 address; one subscriber usually controls a whole /64. */
export function ipv6Prefix64(ip: string): string {
  const addr = ip.split("%")[0]!.toLowerCase(); // drop any zone id
  const halves = addr.split("::");
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length > 1 && halves[1] ? halves[1].split(":") : [];
  const fill = halves.length > 1 ? Array<string>(Math.max(0, 8 - head.length - tail.length)).fill("0") : [];
  const groups = [...head, ...fill, ...tail];
  return groups
    .slice(0, 4)
    .map((g) => (parseInt(g, 16) || 0).toString(16))
    .join(":") + "::/64";
}

/**
 * Rate-limit key for a caller. The address comes from API Gateway's sourceIp (not a spoofable header). It is
 * hashed so no raw IP address is ever written to the database, and IPv6 callers are grouped by /64 so rotating
 * through addresses in one allocation does not multiply their allowance.
 */
export function clientKey(ip: string | undefined): string {
  if (!ip) return "unknown";
  const k = ip.includes(":") && !ip.includes(".") ? ipv6Prefix64(ip) : ip;
  return sha256(k).slice(0, 16);
}

/**
 * Blocks browser requests that another website makes on a visitor's behalf (an <img>, a form or a fetch from a
 * foreign page). Without this, any site could make its visitors' browsers spend this app's data-provider quota
 * or create journeys, spreading the load across many addresses so per-address rate limits do not bite.
 * Browsers always send Origin on cross-origin fetches and Sec-Fetch-Site on modern versions; non-browser
 * clients send neither and are unaffected (they are subject to the rate limits like everyone else).
 */
export function crossSiteBlocked(req: HttpRequest, allowedOrigins: readonly string[]): boolean {
  const origin = req.headers["origin"];
  if (origin !== undefined) {
    if (allowedOrigins.includes(origin)) return false;
    const host = req.headers["host"];
    return !(host && (origin === `https://${host}` || origin === `http://${host}`));
  }
  const site = req.headers["sec-fetch-site"];
  return site === "cross-site" || site === "same-site";
}

function isJsonRequest(req: HttpRequest): boolean {
  const ct = (req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
  return ct === "application/json";
}

function maskEmail(e: string) {
  const [u, d] = e.split("@");
  return `${(u ?? "").slice(0, 1)}***@${d ?? ""}`;
}

function checkDates(legs: LegInput[], now: number) {
  const today = istDate(now);
  for (const l of legs) {
    if (l.date < addDays(today, -1) || l.date > addDays(today, 14)) {
      throw new ValidationError(`Date ${l.date} is outside the supported window (yesterday to 14 days ahead)`);
    }
  }
}

async function runAdvice(
  deps: Deps,
  legs: LegInput[],
  minTransfer: number,
  opts: { alternatives: boolean; stored?: boolean },
): Promise<Advice> {
  const now = deps.now();
  // New requests must fall in the booking window. A stored journey was checked when it was created; checking
  // again made "Check now" fail on multi-day journeys once the first train's date was more than a day old.
  if (!opts.stored) checkDates(legs, now);
  const rail = await deps.budgetedRail("ondemand", now);
  const loader = new SignalLoader(deps.db, rail, deps.weather, now);
  const ctx = await makeCtx(deps.db, deps.cfg, rail, loader, now, { logPredictions: false, alternatives: opts.alternatives });
  return advise(ctx, { legs, minTransferMin: minTransfer });
}

export async function handleRequest(deps: Deps, req: HttpRequest): Promise<HttpResponse> {
  const method = req.method.toUpperCase();
  const path = req.path.replace(/\/+$/, "") || "/";
  try {
    // CORS preflight: API Gateway adds the Access-Control-* headers for the configured origin; we just
    // have to answer 2xx (browsers reject a preflight that is not).
    if (method === "OPTIONS") return { status: 204, headers: { ...secHeaders() }, body: "" };

    if (method === "GET") {
      const key = path === "/index.html" ? "/" : path;
      const asset = key === "/config.js" ? { type: "text/javascript; charset=utf-8", body: 'window.FOG_API_BASE="";\n' } : ASSETS[key];
      if (asset) {
        return {
          status: 200,
          headers: {
            "content-type": asset.type,
            "cache-control": key === "/" || key === "/config.js" ? "no-cache" : "public, max-age=300",
            ...secHeaders(),
          },
          body: asset.body,
        };
      }
    }
    if (req.body && Buffer.byteLength(req.body, "utf8") > MAX_BODY) return json(413, { error: "Request too large" });

    const ck = clientKey(req.ip);
    if (path.startsWith("/api/") && crossSiteBlocked(req, deps.cfg.allowedOrigins)) {
      return json(403, { error: "Requests from other websites are not allowed" });
    }
    if (method === "POST" && !isJsonRequest(req)) return json(415, { error: "Content-Type must be application/json" });

    if (method === "GET" && path === "/api/health") {
      if (!(await rateLimit(deps, `hl#${ck}`, 60, 60))) return json(429, { error: "Too many requests" });
      return json(200, await health(deps));
    }

    const trainMatch = /^\/api\/trains\/([0-9A-Za-z_/-]{1,20})$/.exec(path);
    if (method === "GET" && trainMatch) {
      const now = deps.now();
      if (!(await rateLimit(deps, `tr#${ck}`, 60, 60))) return json(429, { error: "Too many requests" });
      const rail = await deps.budgetedRail("ondemand", now);
      const loader = new SignalLoader(deps.db, rail, deps.weather, now);
      const s = await loader.schedule(trainMatch[1]!);
      return json(
        200,
        {
          number: s.number,
          name: s.name,
          type: s.type,
          source: s.source,
          destination: s.destination,
          runDays: s.runDays,
          route: s.route
            .filter((r) => r.isHalt)
            .map((r) => ({ code: r.code, name: r.name, arr: r.arr, dep: r.dep, arrDay: r.arrDay, depDay: r.depDay, km: r.distanceKm })),
        },
        { "cache-control": "private, max-age=3600" },
      );
    }

    if (method === "GET" && path === "/api/stations") {
      if (!(await rateLimit(deps, `st#${ck}`, 20, 60))) return json(429, { error: "Too many requests" });
      const st = await stationListGz(deps);
      if (!st) return json(503, { error: "The station list is unavailable right now. You can still enter train numbers." });
      const headers = {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "public, max-age=86400",
        vary: "accept-encoding",
        ...secHeaders(),
      };
      // Every browser accepts gzip; send plain JSON only to clients that say they cannot.
      if (/\bgzip\b/.test(req.headers["accept-encoding"] ?? "")) {
        return { status: 200, headers: { ...headers, "content-encoding": "gzip" }, body: st.gz.toString("base64"), isBase64Encoded: true };
      }
      return { status: 200, headers, body: gunzipSync(st.gz).toString("utf8") };
    }

    const btw = /^\/api\/between\/([A-Za-z0-9]{1,8})\/([A-Za-z0-9]{1,8})\/(\d{4}-\d{2}-\d{2})$/.exec(path);
    if (method === "GET" && btw) {
      if (!(await rateLimit(deps, `bt#${ck}`, 20, 60))) return json(429, { error: "Too many requests" });
      const from = btw[1]!.toUpperCase();
      const to = btw[2]!.toUpperCase();
      const date = btw[3]!;
      if (!isDateString(date)) throw new ValidationError("date must be YYYY-MM-DD");
      if (from === to) throw new ValidationError("From and To must be different stations");
      checkDates([{ train: "-", from, to, date }], deps.now());
      const trains = await trainsBetween(deps, from, to, date);
      return json(200, { from, to, date, trains }, { "cache-control": "private, max-age=600" });
    }

    if (method === "POST" && path === "/api/advice") {
      if (!(await rateLimit(deps, `adv#${ck}`, 30, 60))) return json(429, { error: "Too many requests" });
      const body = adviceSchema.parse(parseJson(req.body));
      const advice = await runAdvice(deps, body.legs, body.minTransferMin ?? deps.cfg.minTransferDefaultMin, {
        alternatives: true,
      });
      return json(200, advice);
    }

    if (method === "POST" && path === "/api/journeys") {
      const body = journeySchema.parse(parseJson(req.body));
      if (!(await rateLimit(deps, `jn#${ck}`, 5, 3600))) return json(429, { error: "Too many journeys created from this address" });
      if (!(await rateLimit(deps, `jm#${sha256(body.email).slice(0, 16)}`, 3, 86400))) {
        return json(429, { error: "Too many journeys for this e-mail address today" });
      }
      const active = (await listJourneys(deps.db)).filter((j) => j.expiresAt > deps.now());
      if (active.length >= deps.cfg.maxActiveJourneys) {
        return json(503, { error: "Fog Mode is at capacity: its data-provider quota cannot support more watched journeys right now." });
      }
      const minTransfer = body.minTransferMin ?? deps.cfg.minTransferDefaultMin;
      const advice = await runAdvice(deps, body.legs, minTransfer, { alternatives: false });
      const id = randomBytes(9).toString("base64url");
      const token = randomBytes(24).toString("base64url");
      const now = deps.now();
      const first = advice.legs[0]!;
      const last = advice.legs[advice.legs.length - 1]!;
      const journey: Journey = {
        id,
        legs: body.legs,
        minTransferMin: minTransfer,
        contact: { kind: "email", endpoint: body.email },
        tokenHash: sha256(token),
        createdAt: now,
        firstDepartureMs: first.from.schedMs,
        expiresAt: last.to.schedMs + 6 * HOUR_MS,
        state: { alerts: {}, sentEve: false, sentLeave: false, lastCheckedAt: null },
      };
      const arn = await deps.notifier.subscribe(journey.contact, id);
      if (arn) journey.subscriptionArn = arn;
      await putJourney(deps.db, journey);
      log.info("journey created", { id, legs: body.legs.length });
      return json(201, {
        id,
        token, // shown once; only its hash is stored
        expiresAt: journey.expiresAt,
        confirmEmail: true,
        advice,
      });
    }

    const jm = /^\/api\/journeys\/([A-Za-z0-9_-]{6,32})$/.exec(path);
    if (jm && (method === "GET" || method === "DELETE")) {
      // A valid token's GET re-runs the forecast (provider quota), so even owners are rate limited.
      if (!(await rateLimit(deps, `jg#${ck}`, 20, 60))) return json(429, { error: "Too many requests" });
      const tok = bearer(req);
      const j = await getJourney(deps.db, jm[1]!);
      // Same answer for "missing" and "wrong token" so ids cannot be probed.
      if (!j || !tok || !safeEqualHex(j.tokenHash, sha256(tok))) return json(404, { error: "Journey not found" });
      if (method === "DELETE") {
        if (j.subscriptionArn) await deps.notifier.unsubscribe(j.subscriptionArn);
        await deleteJourney(deps.db, j.id);
        return json(200, { deleted: true });
      }
      const advice = await runAdvice(deps, j.legs, j.minTransferMin, { alternatives: true, stored: true });
      return json(200, {
        id: j.id,
        legs: j.legs,
        minTransferMin: j.minTransferMin,
        email: maskEmail(j.contact.endpoint),
        createdAt: j.createdAt,
        expiresAt: j.expiresAt,
        lastCheckedAt: j.state.lastCheckedAt,
        advice,
      });
    }

    return json(404, { error: "Not found" });
  } catch (e) {
    return errorResponse(e);
  }
}

function parseJson(body: string | undefined): unknown {
  if (!body) throw new ValidationError("Request body is required");
  try {
    return JSON.parse(body);
  } catch {
    throw new ValidationError("Request body is not valid JSON");
  }
}

function errorResponse(e: unknown): HttpResponse {
  if (e instanceof z.ZodError) {
    return json(400, { error: e.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ") });
  }
  if (e instanceof ValidationError) return json(400, { error: e.message });
  if (e instanceof UnknownTrainError) return json(404, { error: e.message });
  if (e instanceof StationNotFoundError) return json(404, { error: e.message });
  if (e instanceof DataUnavailableError) return json(503, { error: e.message });
  if (e instanceof ProviderError) return json(502, { error: "The railway data provider returned an error. Try again shortly." });
  log.error("unhandled", errInfo(e));
  return json(500, { error: "Something went wrong on our side." });
}

async function health(deps: Deps) {
  const now = deps.now();
  const [ing, ev, c1, c2, budget, journeys, rail] = await Promise.all([
    getIngestHealth(deps.db),
    getEval(deps.db),
    getCalibration(deps.db, 1, now),
    getCalibration(deps.db, 2, now),
    budgetState(deps.db, deps.cfg, now),
    listJourneys(deps.db),
    deps.rail().catch(() => null),
  ]);
  const active = journeys.filter((j) => j.expiresAt > now).length;
  const ageMin = ing ? Math.round((now - ing.at) / MIN_MS) : null;
  const stale = active > 0 && (ageMin === null || ageMin > 180);
  return {
    ok: !!rail && !stale,
    now,
    providerConfigured: !!rail,
    ingest: ing ? { ageMin, polled: ing.polled, failed: ing.failed, skippedForBudget: ing.skippedForBudget } : null,
    quota: {
      remainingMonth: budget.remainingMonth,
      limitMonth: budget.limitMonth,
      dailyAllowance: budget.dailyAllowance,
      daysUntilReset: budget.daysUntilReset,
    },
    model: {
      calibratedSamples: { lag1: Math.round(c1.n), lag2plus: Math.round(c2.n) },
      coefficients: { lag1: c1.beta.map((b) => +b.toFixed(2)) },
      evaluation: ev ?? null,
    },
    journeysWatched: active,
  };
}
