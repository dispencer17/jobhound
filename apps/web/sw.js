// The app's offline shell. VERSION must match APP_BUILD in js/version.js
// (apps/web-test/smoke.mjs checks): bump both with every change to the app.
//
// The app is served by Job Hound on this computer. Its own files are fetched
// network-first, so every load gets the newest build; the cache is only the
// fallback for when the computer can't be reached. A new worker takes over as
// soon as it installs, and app.js reloads the page when that won't interrupt
// anything.
//
// Never touched (no respondWith, so the browser asks the server directly):
//   · anything from another origin
//   · any method but GET
//   · the server's live routes: /api (data, the event stream, documents,
//     tasks), /internal, /pair and /open. These must never come from a cache:
//     an event stream never ends, documents are the user's own files, a
//     pairing address carries a one-time code, and an /open address carries a
//     one-time ticket whose answer lets this browser in (a cached copy would
//     hand out a pass that is no longer good, or one meant for someone else).
//
// SHELL must list every file the app loads, and every one must exist: one
// missing file fails the whole install (cache.addAll is all-or-nothing).
// apps/web-test/shell-sw.test.mjs checks both.
const VERSION = "42";
const CACHE = `jobdash-v${VERSION}`;
const SHELL = [
  "./", "index.html", "manifest.webmanifest",
  "css/app.css", "css/panels.css", "css/usage.css",
  "js/app.js", "js/version.js", "js/seed.js", "js/glossary.js", "js/state.js", "js/scoring.js",
  "js/render.js", "js/modals.js", "js/events.js", "js/util.js", "js/onboarding.js", "js/review.js",
  "js/profile.js", "js/kv.js", "js/sync.js", "js/local-client.js", "js/api.js",
  "js/agent.js", "js/providers.js", "js/phone.js", "js/addrole.js", "js/bridge.js",
  "js/apply.js", "js/applyui.js", "js/engage.js", "js/cleanup.js", "js/setup-store.js", "js/setup.js", "js/update.js", "js/appupdate.js", "js/releases.js",
  "js/people.js", "js/peopleui.js", "js/wayin.js", "js/signals.js", "js/usage.js", "js/usageview.js",
  "js/map.js", "js/places.js", "js/us-map.js", "js/us-detail.js", "js/us-places.js",
  "js/careers.js", "js/careermap.js", "js/us-careers.js", "js/us-career-pay.js", "js/us-career-regions.js", "js/us-career-titles.js", "js/us-prices.js",
  "icons/icon-192.png", "icons/icon-512.png", "icons/icon-512-maskable.png"
];

// True for a path that is one of the server's live routes (a whole segment:
// "/api/jobs" is, "/apiary.js" is not).
const LIVE = ["/api", "/internal", "/pair", "/open"];
function isLive(pathname) {
  if (pathname === "/pair.html") return true;
  return LIVE.some(p => pathname === p || pathname.startsWith(p + "/"));
}

self.addEventListener("install", e => {
  // cache: "reload" skips the browser's HTTP cache so the new shell is really new.
  e.waitUntil(caches.open(CACHE)
    .then(c => c.addAll(SHELL.map(u => new Request(u, { cache: "reload" }))))
    .then(() => self.skipWaiting()));
});

self.addEventListener("activate", e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("message", e => {
  if (e.data?.type === "SKIP_WAITING") self.skipWaiting();
});

self.addEventListener("fetch", e => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (isLive(url.pathname)) return;

  // Keep a copy of a good answer only: a refusal (an unpaired phone's 401)
  // must never become the offline copy.
  const keep = res => {
    if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
    return res;
  };
  const cached = () => caches.match(req, { ignoreSearch: true });

  // Newest build first; the kept copy when the computer can't be reached.
  e.respondWith(fetch(req, { cache: "no-cache" }).then(keep).catch(() =>
    cached().then(hit => hit || (req.mode === "navigate" ? caches.match("index.html") : Response.error()))));
});
