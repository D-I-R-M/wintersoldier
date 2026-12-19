// AWS Amplify Hosting build step: assemble the static site (the same files the API Lambda also serves).
// The API lives on API Gateway; its URL (not a secret) comes from the Amplify env var API_BASE_URL.
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";

const out = process.env.AMPLIFY_OUT ?? "dist-web";
const base = (process.env.API_BASE_URL ?? "").trim().replace(/\/+$/, "");

if (base && !/^https:\/\/[a-z0-9]+\.execute-api\.[a-z0-9-]+\.amazonaws\.com$/.test(base)) {
  console.error(
    `API_BASE_URL must look like https://<api-id>.execute-api.<region>.amazonaws.com (got "${base.slice(0, 80)}")`,
  );
  process.exit(1);
}
if (!base) {
  console.warn("WARNING: API_BASE_URL is not set. The page will load but report 'backend not reachable'.");
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
for (const f of ["index.html", "app.css", "app.js"]) copyFileSync(`src/web/${f}`, `${out}/${f}`);
// JSON.stringify yields a safe JS string literal; the regex above already restricts the value.
writeFileSync(`${out}/config.js`, `window.FOG_API_BASE=${JSON.stringify(base)};\n`);
console.log(`site assembled in ${out}/ (api base: ${base || "none"})`);
