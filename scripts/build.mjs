// Bundles each Lambda into build/lambda/<name>/index.mjs (AWS SDK v3 comes from the Lambda runtime), then
// assembles the static website into dist/ (what Amplify Hosting serves; see amplify-build.mjs).
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
execFileSync(process.execPath, [fileURLToPath(new URL("./gen-page.mjs", import.meta.url))], { stdio: "inherit" });
rmSync(`${root}build`, { recursive: true, force: true });

for (const name of ["api", "ingest", "monitor", "evaluate"]) {
  mkdirSync(`${root}build/lambda/${name}`, { recursive: true });
  await build({
    entryPoints: [`${root}src/handlers/${name}.ts`],
    outfile: `${root}build/lambda/${name}/index.mjs`,
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    minify: true,
    sourcemap: "linked",
    external: ["@aws-sdk/*"],
    legalComments: "none",
    logLevel: "warning",
  });
  const kb = (statSync(`${root}build/lambda/${name}/index.mjs`).size / 1024).toFixed(0);
  console.log(`built build/lambda/${name}/index.mjs (${kb} KB)`);
}

// The website. API_BASE_URL (or api_base_url) comes from the Amplify environment; it is not a secret.
execFileSync(process.execPath, [fileURLToPath(new URL("./amplify-build.mjs", import.meta.url))], { stdio: "inherit", cwd: root });
