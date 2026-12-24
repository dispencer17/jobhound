// The app's version: the ONE place it is set.
//
// There is one product version: the release Job Hound's server and its
// installer carry (apps/server/package.json, apps/desktop/src-tauri/
// tauri.conf.json). The header shows it; render.js replaces it with the one
// the server reports once it answers. PRODUCT_VERSION is that release, so the
// header is right before then too.
//
// The web app's own build counter is shown in the footer ("build N") and is
// the service worker's VERSION (its cache name), so a new build reaches every
// browser. Ship a change to the web app: bump APP_BUILD, APP_DATE and
// APP_NOTE here, the VERSION line in sw.js, and the two stamps in index.html
// (verline and verfoot), all together. apps/web-test/smoke.mjs checks they agree.
export const PRODUCT_VERSION = "0.1.0";
export const APP_BUILD = "28";
export const APP_DATE = "2026-12-23";
export const APP_NOTE = "Employer packs for more fields, and a gentler search";

/** The header line: the product version (the server's, when known), the date and the note. */
export function versionLine(product = PRODUCT_VERSION) {
  return `v${product} · ${APP_DATE} · ${APP_NOTE}`;
}

/** The footer stamp: this web app's build. */
export function footLine() {
  return `Job Hound build ${APP_BUILD} · ${APP_DATE}`;
}
