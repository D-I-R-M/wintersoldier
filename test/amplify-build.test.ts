import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const run = (env: Record<string, string>) => {
  const out = mkdtempSync(join(tmpdir(), "fog-site-"));
  const r = spawnSync(process.execPath, ["scripts/amplify-build.mjs"], {
    // API_BASE_URL_FILE points at a missing file unless a test says otherwise, so the committed fallback never leaks in.
    env: { PATH: process.env.PATH ?? "", AMPLIFY_OUT: out, API_BASE_URL_FILE: join(out, "no-such-file.txt"), ...env },
    encoding: "utf8",
  });
  return { out, status: r.status, stderr: r.stderr };
};

describe("amplify build", () => {
  it("assembles the site and writes the API base into config.js", () => {
    const r = run({ API_BASE_URL: "https://abc123.execute-api.ap-south-1.amazonaws.com/" });
    expect(r.status).toBe(0);
    expect(readdirSync(r.out).sort()).toEqual(["app.css", "app.js", "config.js", "index.html"]);
    expect(readFileSync(join(r.out, "config.js"), "utf8")).toBe('window.FOG_API_BASE="https://abc123.execute-api.ap-south-1.amazonaws.com";\n');
  });
  it("stamps the page with content-hashed asset URLs that match the config it ships with", () => {
    const a = run({ API_BASE_URL: "https://abc123.execute-api.ap-south-1.amazonaws.com" });
    const b = run({ API_BASE_URL: "https://def456.execute-api.ap-south-1.amazonaws.com" });
    const html = (d: string) => readFileSync(join(d, "index.html"), "utf8");
    expect(html(a.out)).not.toContain("__V__");
    expect(html(a.out)).toMatch(/app\.js\?v=[a-f0-9]{10}/);
    // a different API address means a different config.js, so the stamp must change too
    expect(html(a.out)).not.toBe(html(b.out));
  });
  it("refuses a value that is not an API Gateway URL (no script injection through config)", () => {
    const r = run({ API_BASE_URL: 'https://evil.example"; alert(1);//' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/API_BASE_URL must look like/);
  });
  it("accepts the lower-case variable name too (Linux build hosts are case-sensitive)", () => {
    const r = run({ api_base_url: "https://abc123.execute-api.ap-south-1.amazonaws.com" });
    expect(r.status).toBe(0);
    expect(readFileSync(join(r.out, "config.js"), "utf8")).toContain("abc123.execute-api.ap-south-1.amazonaws.com");
  });
  it("falls back to deploy/api-base-url.txt when the build environment passes no variable", () => {
    const dir = mkdtempSync(join(tmpdir(), "fog-base-"));
    const file = join(dir, "api-base-url.txt");
    writeFileSync(file, "https://zzz999.execute-api.ap-south-1.amazonaws.com\n");
    const r = run({ API_BASE_URL_FILE: file });
    expect(r.status).toBe(0);
    expect(readFileSync(join(r.out, "config.js"), "utf8")).toContain("zzz999.execute-api.ap-south-1.amazonaws.com");
    // the environment variable wins over the file
    const r2 = run({ API_BASE_URL_FILE: file, API_BASE_URL: "https://abc123.execute-api.ap-south-1.amazonaws.com" });
    expect(readFileSync(join(r2.out, "config.js"), "utf8")).toContain("abc123");
  });
  it("the committed fallback file holds a valid API Gateway origin", () => {
    const v = readFileSync("deploy/api-base-url.txt", "utf8").trim();
    expect(v).toMatch(/^https:\/\/[a-z0-9]+\.execute-api\.[a-z0-9-]+\.amazonaws\.com$/);
  });
  it("still builds, with an empty base, when the variable is unset", () => {
    const r = run({});
    expect(r.status).toBe(0);
    expect(readFileSync(join(r.out, "config.js"), "utf8")).toBe('window.FOG_API_BASE="";\n');
    expect(readFileSync(join(r.out, "index.html"), "utf8")).toContain("connect-src 'self';");
  });
  it("pins the page's CSP to the exact API origin, not every API Gateway in the region", () => {
    const r = run({ API_BASE_URL: "https://abc123.execute-api.ap-south-1.amazonaws.com" });
    const html = readFileSync(join(r.out, "index.html"), "utf8");
    expect(html).not.toContain("__API__");
    expect(html).toContain("connect-src 'self' https://abc123.execute-api.ap-south-1.amazonaws.com;");
    expect(html).not.toContain("*.execute-api");
  });
  it("customHttp.yml allows exactly the API origin in deploy/api-base-url.txt", () => {
    const base = readFileSync("deploy/api-base-url.txt", "utf8").trim();
    const yml = readFileSync("customHttp.yml", "utf8");
    const value = /value: "(default-src[^"]+)"/.exec(yml)?.[1] ?? "";
    const csp = /connect-src ([^;]+);/.exec(value)?.[1];
    expect(csp).toBe(`'self' ${base}`);
    expect(yml).toContain("frame-ancestors 'none'");
    expect(yml).toMatch(/X-Frame-Options\s*\n\s*value: DENY/);
  });
});

describe("withApiOrigin", () => {
  it("refuses anything but a bare https origin, so nothing can be injected into the CSP", async () => {
    const { withApiOrigin } = await import("../scripts/web-assets.mjs");
    expect(withApiOrigin("connect-src 'self'__API__;", "")).toBe("connect-src 'self';");
    expect(withApiOrigin("connect-src 'self'__API__;", "https://a.b")).toBe("connect-src 'self' https://a.b;");
    expect(() => withApiOrigin("x", "https://a.b; script-src *")).toThrow();
    expect(() => withApiOrigin("x", 'https://a.b"><script>')).toThrow();
    expect(() => withApiOrigin("x", "http://a.b")).toThrow();
  });
});
