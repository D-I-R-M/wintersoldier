// AWS Amplify Hosting build step: assemble the static site (the same files the API Lambda also serves).
// The API lives on API Gateway; its URL (not a secret) comes from the Amplify env var API_BASE_URL.
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { versionedHtml, withApiOrigin } from "./web-assets.mjs";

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
for (const f of ["app.css", "app.js"]) copyFileSync(`src/web/${f}`, `${out}/${f}`);
// JSON.stringify yields a safe JS string literal; the regex above already restricts the value.
const config = `window.FOG_API_BASE=${JSON.stringify(base)};\n`;
writeFileSync(`${out}/config.js`, config);
const html = readFileSync("src/web/index.html", "utf8").replace(/\r\n/g, "\n");
const css = readFileSync("src/web/app.css", "utf8").replace(/\r\n/g, "\n");
const js = readFileSync("src/web/app.js", "utf8").replace(/\r\n/g, "\n");
// The page's CSP <meta> may connect only to itself and this exact API origin (not every API Gateway in the region).
writeFileSync(`${out}/index.html`, versionedHtml(withApiOrigin(html, base), css, js, config));
console.log(`site assembled in ${out}/ (api base: ${base || "none"})`);
