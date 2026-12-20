// Shared by the page generator, the Amplify build and the tests: stamps the page's script and style URLs with a
// content hash (app.js?v=<hash>) so a returning browser can never pair a new index.html with a stale cached script.
import { createHash } from "node:crypto";

export function webVersion(...parts) {
  const h = createHash("sha256");
  for (const p of parts) h.update(p).update("\u0000");
  return h.digest("hex").slice(0, 10);
}

/** index.html carries the placeholder __V__; replace it with the version of everything it loads. */
export function versionedHtml(html, ...parts) {
  const v = webVersion(...parts);
  return html.replaceAll("__V__", v);
}

/**
 * index.html carries a Content-Security-Policy <meta> tag (it protects the page even where the host sends no
 * CSP header, e.g. Amplify Hosting without custom headers). Its connect-src ends in the placeholder __API__,
 * replaced here by the API origin the page talks to, or by nothing when the API is same-origin.
 */
export function withApiOrigin(html, apiBase) {
  if (apiBase && !/^https:\/\/[a-z0-9.-]+$/.test(apiBase)) throw new Error("API origin must be https://<host> with no path");
  return html.replaceAll("__API__", apiBase ? ` ${apiBase}` : "");
}
