// "Job Hound was updated": the Refresh notice on a page that was left open.
//
// The page comes from the computer Job Hound runs on. When that one is
// updated, a page still open elsewhere (a phone, another computer's Job Hound
// window, a browser tab) keeps running the old app. app.js already hears of an
// update from its service worker, but only a secure page has one, and a page
// on a plain http network address is not.
//
// So the page asks Job Hound: GET /api/health carries `webBuild`, the build
// number of the app being served now. When that is not this page's own
// (APP_BUILD), the notice is offered. (`version` in the same answer is the
// release, which two builds of the app can share.)
//
// It asks each time the live feed opens ("feed-open" from sync.js). An update
// restarts Job Hound, which breaks every page's feed, so the first moment the
// new app can be there is when the feed opens again.
//
// It never reloads the page itself, offers one notice for one build, and says
// nothing when the question fails or its answer names no build (a device that
// is not paired gets none). Nothing here runs at import time.
import { api } from "./api.js";
import { APP_BUILD } from "./version.js";
import { on, off } from "./util.js";

/**
 * Start looking. `show()` puts the notice up; app.js hands in the one its
 * service worker uses. `ask` is for tests. → a function that stops it.
 */
export function watchForUpdate({ show, ask = () => api("/api/health") } = {}) {
  let told = "";
  const look = async () => {
    let health = null;
    try { health = await ask(); } catch { return; }      // the chip says why; the next feed asks again
    const build = health?.webBuild;
    if (typeof build !== "string" || !/^\d{1,9}$/.test(build)) return;
    if (build === APP_BUILD || build === told) return;
    told = build;
    show();
  };
  on("feed-open", look);
  return () => off("feed-open", look);
}
