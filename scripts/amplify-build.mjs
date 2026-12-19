// AWS Amplify Hosting build step: assemble the static site (the same files the API Lambda also serves).
// The API lives on API Gateway; its URL (not a secret) comes from the Amplify env var API_BASE_URL.
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const out = process.env.AMPLIFY_OUT ?? "dist";
// Environment variable names are case-sensitive on Linux build hosts; accept the lower-case spelling too.
// Fallback when the build environment passes no variable: a committed file holding the public API address.
const fallbackFile = process.env.API_BASE_URL_FILE ?? "deploy/api-base-url.txt";
const fromFile = existsSync(fallbackFile) ? readFileSync(fallbackFile, "utf8") : "";
const base = (process.env.API_BASE_URL || process.env.api_base_url || fromFile).trim().replace(/\/+$/, "");

if (base && !/^https:\/\/[a-z0-9]+\.execute-api\.[a-z0-9-]+\.amazonaws\.com$/.test(base)) {
  console.error(
    `API_BASE_URL must look like https://<api-id>.execute-api.<region>.amazonaws.com (got "${base.slice(0, 80)}")`,
  );
  process.exit(1);
}
if (!base) {
  console.warn("WARNING: API_BASE_URL is not set (and no deploy/api-base-url.txt). The page will load but report 'backend not reachable'.");
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
for (const f of ["index.html", "app.css", "app.js"]) copyFileSync(`src/web/${f}`, `${out}/${f}`);
// JSON.stringify yields a safe JS string literal; the regex above already restricts the value.
writeFileSync(`${out}/config.js`, `window.FOG_API_BASE=${JSON.stringify(base)};\n`);
console.log(`site assembled in ${out}/ (api base: ${base || "none"})`);
