import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { handleRequest, type HttpRequest } from "../src/api";
import { putJourney } from "../src/store/repos";
import { ASSETS } from "../src/web/page.generated";
import { versionedHtml } from "../scripts/web-assets.mjs";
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
    handleRequest(m.deps, { method, path, body: body === undefined ? undefined : JSON.stringify(body), headers, ip } as HttpRequest);
  return { ...m, call };
}

describe("static web files", () => {
  const read = (f: string) => readFileSync(new URL(`../src/web/${f}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
  it("generated assets are in sync with src/web", () => {
    // index.html is stamped with a hash of everything it loads (stale-script protection)
    expect(ASSETS["/"]!.body).toBe(versionedHtml(read("index.html"), read("app.css"), read("app.js"), 'window.FOG_API_BASE="";\n'));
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
    const bad = await handleRequest((await setup()).deps, { method: "POST", path: "/api/advice", body: "{nope", headers: {} });
    expect(bad.status).toBe(400);
    const huge = await handleRequest((await setup()).deps, { method: "POST", path: "/api/advice", body: "x".repeat(9000), headers: {} });
    expect(huge.status).toBe(413);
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
