import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const run = (env: Record<string, string>) => {
  const out = mkdtempSync(join(tmpdir(), "fog-site-"));
  const r = spawnSync(process.execPath, ["scripts/amplify-build.mjs"], {
    env: { PATH: process.env.PATH ?? "", AMPLIFY_OUT: out, ...env },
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
  it("refuses a value that is not an API Gateway URL (no script injection through config)", () => {
    const r = run({ API_BASE_URL: 'https://evil.example"; alert(1);//' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/API_BASE_URL must look like/);
  });
  it("still builds, with an empty base, when the variable is unset", () => {
    const r = run({});
    expect(r.status).toBe(0);
    expect(readFileSync(join(r.out, "config.js"), "utf8")).toBe('window.FOG_API_BASE="";\n');
  });
});
