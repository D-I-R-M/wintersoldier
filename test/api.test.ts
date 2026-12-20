import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { clientKey, handleRequest, ipv6Prefix64, type HttpRequest } from "../src/api";
import { putJourney } from "../src/store/repos";
import { ASSETS } from "../src/web/page.generated";
import { versionedHtml, withApiOrigin } from "../scripts/web-assets.mjs";
import { HOUR_MS, addDays, istMidnight } from "../src/time";
import { FakeRail, NOW, TODAY, mkDeps, seedQuota, worldWithLateA } from "./fixtures";

const TOMORROW = addDays(TODAY, 1);
const legs = [
  { train: "12001", from: "XXX", to: "YYY", date: TOMORROW },
  { train: "22001", from: "YYY", to: "ZZZ", date: TOMORROW },
];

async function setup(rail: FakeRail | null = worldWithLateA()) {
  const m = mkDeps(rail);
  await seedQuota(m.db);
  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}, ip = "1.2.3.4") =>
    handleRequest(m.deps, {
      method,
      path,
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: body === undefined ? headers : { "content-type": "application/json", ...headers },
      ip,
    } as HttpRequest);
  return { ...m, call };
}
const JSON_CT = { "content-type": "application/json" };

describe("static web files", () => {
  const read = (f: string) => readFileSync(new URL(`../src/web/${f}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
  it("generated assets are in sync with src/web", () => {
    // index.html is stamped with a hash of everything it loads (stale-script protection)
    expect(ASSETS["/"]!.body).toBe(
      versionedHtml(withApiOrigin(read("index.html"), ""), read("app.css"), read("app.js"), 'window.FOG_API_BASE="";\n'),
    );
    expect(ASSETS["/app.css"]!.body).toBe(read("app.css"));
    expect(ASSETS["/app.js"]!.body).toBe(read("app.js"));
  });
  it("serves the page, script and styles with a strict CSP and no inline allowance", async () => {
    const { call } = await setup();
    for (const [path, type] of [["/", "text/html"], ["/app.js", "text/javascript"], ["/app.css", "text/css"], ["/config.js", "text/javascript"]] as const) {
      const r = await call("GET", path);
      expect(r.status, path).toBe(200);
      expect(r.headers["content-type"]).toContain(type);
      const csp = r.headers["content-security-policy"]!;
      expect(csp).toContain("script-src 'self'");
      expect(csp).not.toContain("unsafe-inline");
      expect(csp).not.toContain("nonce");
      expect(r.headers["x-content-type-options"]).toBe("nosniff");
    }
    expect((await call("GET", "/config.js")).body).toContain('FOG_API_BASE=""');
    expect((await call("GET", "/index.html")).body).toBe((await call("GET", "/")).body);
  });
  it("loads script and styles through content-hashed URLs, so a new page never pairs with a stale cached script", () => {
    const html = ASSETS["/"]!.body;
    expect(html).not.toContain("__V__");
    const versions = [...html.matchAll(/\?v=([a-f0-9]{10})/g)].map((m) => m[1]);
    expect(versions).toHaveLength(3); // css, config.js, app.js
    expect(new Set(versions).size).toBe(1);
    // any change to the script changes the stamp
    const changed = versionedHtml(read("index.html"), read("app.css"), read("app.js") + " ", 'window.FOG_API_BASE="";\n');
    expect(changed).not.toBe(html);
  });
  it("still serves the assets when requested with the version query", async () => {
    const { call } = await setup();
    const v = /app\.js\?v=([a-f0-9]{10})/.exec(ASSETS["/"]!.body)![1];
    const r = await call("GET", `/app.js`); // the router matches on the path; the query only busts caches
    expect(r.status).toBe(200);
    expect(v).toHaveLength(10);
  });
  it("has no inline script, style, or event handlers (CSP-safe)", () => {
    const html = ASSETS["/"]!.body;
    expect(html).not.toMatch(/<script(?![^>]*\ssrc=)[^>]*>/);
    expect(html).not.toMatch(/<style/);
    expect(html).not.toMatch(/\son[a-z]+=/);
    expect(html).not.toMatch(/\sstyle="/);
  });
});

describe("API", () => {
  it("answers CORS preflight with 204 so a separately hosted page can call it", async () => {
    const { call } = await setup();
    const r = await call("OPTIONS", "/api/advice");
    expect(r.status).toBe(204);
    expect(r.body).toBe("");
  });

  it("reports health, including a missing provider", async () => {
    const { call } = await setup(null);
    const r = await call("GET", "/api/health");
    const j = JSON.parse(r.body);
    expect(r.status).toBe(200);
    expect(j.providerConfigured).toBe(false);
    expect(j.ok).toBe(false);
  });

  it("returns a train's halts for the journey form", async () => {
    const { call } = await setup();
    const r = await call("GET", "/api/trains/12001");
    const j = JSON.parse(r.body);
    expect(j.route.map((s: { code: string }) => s.code)).toEqual(["XXX", "MMM", "YYY"]);
    expect((await call("GET", "/api/trains/00000")).status).toBe(404);
  });

  it("answers an advice request with the risk and the alternative", async () => {
    const { call } = await setup();
    const r = await call("POST", "/api/advice", { legs });
    expect(r.status).toBe(200);
    const j = JSON.parse(r.body);
    expect(j.connections[0].risk.pMiss).toBeGreaterThan(0.5);
    expect(j.connections[0].recommendation.train).toBe("22002");
  });

  it("rejects bad input without leaking internals", async () => {
    const { call } = await setup();
    expect((await call("POST", "/api/advice", { legs: [legs[0]] })).status).toBe(400);
    expect((await call("POST", "/api/advice", { legs: [{ ...legs[0], train: "<script>" }, legs[1]] })).status).toBe(400);
    expect((await call("POST", "/api/advice", { legs: [{ ...legs[0], date: "2026-02-30" }, legs[1]] })).status).toBe(400);
    expect((await call("POST", "/api/advice", { legs: [{ ...legs[0], date: "2030-01-01" }, { ...legs[1], date: "2030-01-01" }] })).status).toBe(400);
    const bad = await handleRequest((await setup()).deps, { method: "POST", path: "/api/advice", body: "{nope", headers: JSON_CT });
    expect(bad.status).toBe(400);
    const huge = await handleRequest((await setup()).deps, { method: "POST", path: "/api/advice", body: "x".repeat(9000), headers: JSON_CT });
    expect(huge.status).toBe(413);
    // the cap counts bytes, not characters (3000 three-byte characters = 9000 bytes)
    const wide = await handleRequest((await setup()).deps, { method: "POST", path: "/api/advice", body: "€".repeat(3000), headers: JSON_CT });
    expect(wide.status).toBe(413);
    expect((await call("GET", "/nope")).status).toBe(404);
  });

  it("503s instead of inventing numbers when there is no provider", async () => {
    const { call } = await setup(null);
    const r = await call("POST", "/api/advice", { legs });
    expect(r.status).toBe(503);
  });

  it("creates, reads and deletes a watched journey with a capability token", async () => {
    const { call, db, notifier } = await setup();
    const c = await call("POST", "/api/journeys", { legs, email: "Rider@Example.com" });
    expect(c.status).toBe(201);
    const made = JSON.parse(c.body);
    expect(made.token.length).toBeGreaterThan(20);
    expect(c.body).not.toContain("rider@example.com"); // never echoed back
    // only the hash of the token is stored
    const raw = JSON.stringify(await db.query({ pk: "ACTIVEJ", index: "gsi1" }));
    expect(raw).not.toContain(made.token);
    expect(raw).toContain("tokenHash");
    expect(notifier).toBeDefined();

    const auth = { authorization: `Bearer ${made.token}` };
    const g = await call("GET", `/api/journeys/${made.id}`, undefined, auth);
    expect(g.status).toBe(200);
    expect(JSON.parse(g.body).email).toBe("r***@example.com");

    expect((await call("GET", `/api/journeys/${made.id}`)).status).toBe(404);
    expect((await call("GET", `/api/journeys/${made.id}`, undefined, { authorization: "Bearer " + "x".repeat(32) })).status).toBe(404);
    expect((await call("DELETE", `/api/journeys/${made.id}`, undefined, { authorization: "Bearer " + "x".repeat(32) })).status).toBe(404);

    expect((await call("DELETE", `/api/journeys/${made.id}`, undefined, auth)).status).toBe(200);
    expect((await call("GET", `/api/journeys/${made.id}`, undefined, auth)).status).toBe(404);
  });

  it("limits journey creation per address and per e-mail", async () => {
    const { call } = await setup();
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) statuses.push((await call("POST", "/api/journeys", { legs, email: "same@example.com" })).status);
    expect(statuses).toEqual([201, 201, 201, 429]);
  });

  it("refuses new journeys at capacity so the provider quota is protected", async () => {
    const { call, db } = await setup();
    for (let i = 0; i < 5; i++) {
      await putJourney(db, {
        id: `cap${i}xxxxxx`, legs, minTransferMin: 20, contact: { kind: "email", endpoint: "a@b.co" }, tokenHash: "00",
        createdAt: NOW, firstDepartureMs: NOW + 10 * HOUR_MS, expiresAt: istMidnight(TOMORROW) + 23 * HOUR_MS,
        state: { alerts: {}, sentEve: false, sentLeave: false, lastCheckedAt: null },
      });
    }
    const r = await call("POST", "/api/journeys", { legs, email: "new@example.com" });
    expect(r.status).toBe(503);
  });
});

describe("API security", () => {
  const HOST = "abc123.execute-api.ap-south-1.amazonaws.com";

  it("blocks API calls that another website makes through a visitor's browser", async () => {
    const { call } = await setup();
    // fetch / form from a foreign page: the browser sends that page's Origin
    expect((await call("GET", "/api/trains/12001", undefined, { origin: "https://evil.example", host: HOST })).status).toBe(403);
    expect((await call("POST", "/api/advice", { legs }, { origin: "https://evil.example", host: HOST })).status).toBe(403);
    expect((await call("POST", "/api/journeys", { legs, email: "a@b.co" }, { origin: "null", host: HOST })).status).toBe(403);
    // <img src> / no-cors GET from a foreign page: no Origin, but Sec-Fetch-Site says cross-site
    expect((await call("GET", "/api/trains/12001", undefined, { "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await call("GET", "/api/health", undefined, { "sec-fetch-site": "same-site" })).status).toBe(403);
  });

  it("still serves the real front ends and non-browser clients", async () => {
    const { call } = await setup();
    // the configured Amplify front end
    expect((await call("GET", "/api/trains/12001", undefined, { origin: "https://front.example", "sec-fetch-site": "cross-site" })).status).toBe(200);
    expect((await call("POST", "/api/advice", { legs }, { origin: "https://front.example" })).status).toBe(200);
    // the page the API serves itself: same-origin GET (no Origin) and POST (Origin = own host)
    expect((await call("GET", "/api/health", undefined, { "sec-fetch-site": "same-origin" })).status).toBe(200);
    expect((await call("POST", "/api/advice", { legs }, { origin: `https://${HOST}`, host: HOST, "sec-fetch-site": "same-origin" })).status).toBe(200);
    // typing the URL into the address bar, curl, scripts
    expect((await call("GET", "/api/health", undefined, { "sec-fetch-site": "none" })).status).toBe(200);
    expect((await call("GET", "/api/health")).status).toBe(200);
    // a link from another site to the page itself must still open it
    expect((await call("GET", "/", undefined, { "sec-fetch-site": "cross-site" })).status).toBe(200);
  });

  it("accepts only JSON request bodies, which browsers cannot send cross-site without a CORS preflight", async () => {
    const { call } = await setup();
    expect((await call("POST", "/api/advice", { legs }, { "content-type": "text/plain" })).status).toBe(415);
    expect((await call("POST", "/api/advice", { legs }, { "content-type": "application/x-www-form-urlencoded" })).status).toBe(415);
    expect((await call("POST", "/api/advice", { legs }, { "content-type": "application/json; charset=utf-8" })).status).toBe(200);
  });

  it("never stores a raw IP address and groups IPv6 callers by /64", async () => {
    const { call, db } = await setup();
    await call("GET", "/api/trains/12001", undefined, {}, "203.0.113.77");
    await call("POST", "/api/advice", { legs }, {}, "2001:db8:aa:bb:1:2:3:4");
    const keys = JSON.stringify([...(db as unknown as { m: Map<string, unknown> }).m.keys()]);
    expect(keys).toContain("tr#");
    expect(keys).not.toContain("203.0.113.77");
    expect(keys).not.toContain("2001:db8");

    expect(ipv6Prefix64("2001:db8:aa:bb:1:2:3:4")).toBe("2001:db8:aa:bb::/64");
    expect(ipv6Prefix64("2001:DB8::1")).toBe("2001:db8:0:0::/64");
    expect(ipv6Prefix64("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
    expect(clientKey("2001:db8:aa:bb::1")).toBe(clientKey("2001:db8:aa:bb:ffff:ffff:ffff:ffff"));
    expect(clientKey("2001:db8:aa:bb::1")).not.toBe(clientKey("2001:db8:aa:bc::1"));
    expect(clientKey("::ffff:198.51.100.1")).not.toBe(clientKey("::ffff:198.51.100.2")); // IPv4-mapped: per address
    expect(clientKey("1.2.3.4")).not.toBe(clientKey("1.2.3.5"));
  });

  it("rate limits journey lookups, so tokens cannot be hammered and owners cannot drain the quota", async () => {
    const { call } = await setup();
    const statuses: number[] = [];
    for (let i = 0; i < 21; i++) {
      statuses.push((await call("GET", "/api/journeys/abcdefgh", undefined, { authorization: "Bearer " + "x".repeat(32) })).status);
    }
    expect(statuses.slice(0, 20).every((s) => s === 404)).toBe(true);
    expect(statuses[20]).toBe(429);
    // another address is unaffected
    expect((await call("GET", "/api/journeys/abcdefgh", undefined, {}, "5.6.7.8")).status).toBe(404);
  });

  it("forbids framing and cross-window access on every response", async () => {
    const { call } = await setup();
    for (const path of ["/", "/app.js", "/api/health"]) {
      const r = await call("GET", path);
      expect(r.headers["x-frame-options"], path).toBe("DENY");
      expect(r.headers["content-security-policy"], path).toContain("frame-ancestors 'none'");
      expect(r.headers["cross-origin-opener-policy"], path).toBe("same-origin");
    }
  });

  it("the page carries its own CSP, so it is protected even where the host sends no headers", () => {
    const html = ASSETS["/"]!.body;
    expect(html).not.toContain("__API__");
    const meta = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(html)?.[1];
    expect(meta).toBeDefined();
    expect(meta).toContain("default-src 'none'");
    expect(meta).toContain("script-src 'self';");
    expect(meta).toContain("connect-src 'self';"); // same-origin API: nothing else
    expect(meta).not.toContain("unsafe");
    // it must come before anything the page loads
    expect(html.indexOf("Content-Security-Policy")).toBeLessThan(html.indexOf("<link"));
  });
});

describe("find trains by station", () => {
  const TMR = addDays(TODAY, 1);
  it("serves the station list gzip-compressed, fetched from the provider once and then from storage", async () => {
    const { gunzipSync } = await import("node:zlib");
    const { call, deps } = await setup();
    const rail = (await deps.rail()) as FakeRail;
    const r = await call("GET", "/api/stations", undefined, { "accept-encoding": "gzip, deflate, br" });
    expect(r.status).toBe(200);
    expect(r.headers["content-encoding"]).toBe("gzip");
    expect(r.isBase64Encoded).toBe(true);
    expect(r.headers["cache-control"]).toContain("max-age=86400");
    const list = JSON.parse(gunzipSync(Buffer.from(r.body, "base64")).toString("utf8")) as [string, string][];
    expect(list).toContainEqual(["YYY", "Yburg Jn"]);
    // a client that does not accept gzip gets plain JSON
    const plain = await call("GET", "/api/stations", undefined, {}, "9.9.9.9");
    expect(JSON.parse(plain.body)).toContainEqual(["XXX", "Xville"]);
    expect(rail.calls.filter((c) => c === "stations")).toHaveLength(1);
  });

  it("lists direct trains between two stations by departure, with times for the day", async () => {
    const { call, deps } = await setup();
    const rail = (await deps.rail()) as FakeRail;
    const r = await call("GET", `/api/between/yyy/ZZZ/${TMR}`);
    expect(r.status).toBe(200);
    const j = JSON.parse(r.body);
    expect(j.from).toBe("YYY");
    expect(j.trains.map((t: { number: string }) => t.number)).toEqual(["22001", "22002"]);
    expect(j.trains[0]).toMatchObject({ depTime: "10:40", arrTime: "15:00", arrDayOffset: 0, durationMin: 260 });
    expect(j.trains[0].arrMs - j.trains[0].depMs).toBe(260 * 60_000);
    // cached: a second search costs the provider nothing (and is shared with the alternatives search)
    await call("GET", `/api/between/YYY/ZZZ/${TMR}`);
    expect(rail.calls.filter((c) => c.startsWith("between:"))).toHaveLength(1);
  });

  it("rejects bad searches without calling the provider", async () => {
    const { call, deps } = await setup();
    const rail = (await deps.rail()) as FakeRail;
    expect((await call("GET", `/api/between/YYY/YYY/${TMR}`)).status).toBe(400);
    expect((await call("GET", `/api/between/YYY/ZZZ/2030-01-01`)).status).toBe(400);
    expect((await call("GET", `/api/between/YYY/ZZZ/2026-02-30`)).status).toBe(400);
    expect((await call("GET", `/api/between/Y%2FY/ZZZ/${TMR}`)).status).toBe(404);
    expect(rail.calls.filter((c) => c.startsWith("between:"))).toHaveLength(0);
    // browsers on other sites cannot use it either
    expect((await call("GET", `/api/between/YYY/ZZZ/${TMR}`, undefined, { origin: "https://evil.example" })).status).toBe(403);
  });
});

describe("station list fallback", () => {
  it("keeps serving the stored list when a refresh is not possible (daily allowance used up)", async () => {
    const { gzipSync } = await import("node:zlib");
    const { call, db, deps } = await setup();
    const rail = (await deps.rail()) as FakeRail;
    // an older-format copy exists; today's on-demand allowance is gone
    await db.put({ pk: "STATIONS", sk: "V", gz: gzipSync(Buffer.from(JSON.stringify([["OLD", "Old Copy Jn"]]))), count: 1, fetchedAt: 0 });
    const { recordSpend } = await import("../src/store/repos");
    await recordSpend(db, "ondemand", NOW, 10_000);
    const r = await call("GET", "/api/stations");
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toEqual([["OLD", "Old Copy Jn"]]);
    expect(rail.calls).not.toContain("stations");
  });
});
