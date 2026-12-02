/* The board's service worker: the offline half of the installed app, and
 * what makes it open at once.
 *
 * The board is pinned to the phone's home screen for the workshop, where the
 * connection is poor. Without this, opening it there gives the browser's own
 * "no internet" page, and everywhere else an open waits two to three seconds
 * for Vercel to wake a function before anything is on screen. With it:
 *
 *   - Navigations open from the kept copy. Every page that renders signed in
 *     is copied into a cache on the way past; the next navigation to it is
 *     answered from that copy at once (if it is under INSTANT_MAX_AGE_MS),
 *     the fresh page is fetched behind it to replace the copy, and the page
 *     itself re-renders from the server once it is up (a router.refresh in
 *     src/components/offline-mode.tsx, "Catching up." while it runs). With
 *     no copy, or one too old, the navigation goes to the network; when the
 *     network fails the copy is served whatever its age, read-only. Nothing
 *     cached → public/offline.html.
 *   - The installed app starts at /kanban/, which the server redirects to
 *     /kanban. A navigation's own fetch never sees where a redirect goes (it
 *     is an opaque redirect the browser follows by itself), so the hop is
 *     learned by a second fetch behind the open and kept under the asked-for
 *     URL. The open is then two cache hits and no request at all.
 *   - Client-side navigations (Next's RSC payloads) fall back to their copy
 *     when the network fails.
 *   - /_next/static is content-hashed, so it is cache-first forever; images,
 *     fonts and the icons are stale-while-revalidate.
 *   - Writes are not touched here. A server action that fails is a failed
 *     action; the quick-capture queue (src/lib/capture-queue.ts) is the
 *     page's job and the banner says the rest won't save.
 *
 * Registered by src/components/offline-mode.tsx on signed-in pages, in
 * production only — in dev, chunk URLs are not hashed and a cache-first
 * /_next/static would serve stale code. The app is served at
 * tinywork.shop/kanban (basePath), so the worker is /kanban/sw.js. Its scope
 * is /kanban, not /kanban/: the board itself lives at /kanban with no
 * trailing slash, which a /kanban/ scope does not cover — the page everyone
 * opens was the one page the worker never saw. A scope above the script's
 * own directory needs the Service-Worker-Allowed header (next.config.ts).
 * Bump VERSION to drop every cache on the next visit; otherwise the caches
 * are capped and trimmed oldest-first.
 *
 * Plain JS, on purpose: served as-is from public/, outside the Next build.
 * Kept in step with merlin/public/sw.js — same file, different constants.
 */

const VERSION = "v2";
const BASE = "/kanban"; // Next basePath — the worker only sees this subtree (scope /kanban)
const OFFLINE_URL = `${BASE}/offline.html`;

const SHELL = `kanban-shell-${VERSION}`;
const PAGES = `kanban-pages-${VERSION}`;
const RSC = `kanban-rsc-${VERSION}`;
const ASSETS = `kanban-assets-${VERSION}`;

const MAX_PAGES = 40;
const MAX_RSC = 40;
const MAX_ASSETS = 200;

// How old a kept copy may be and still be what the app opens on. This was
// four hours, on the reasoning that last night's page is not one to start
// the day on. In practice it meant the first open of the morning, and any
// open after a long gap, waited the full two-to-three seconds on a blank
// screen — the opens that are noticed most. Now the copy opens whatever
// day it is from, "Catching up." says so, and the server's render replaces
// it a moment later. The cap that is left only keeps out a copy from before
// a long absence. The Date header is the server's clock at render time.
const INSTANT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// A remembered redirect is checked against the server again once it is
// this old, behind the open it was just used for.
const HOP_CHECK_MS = 24 * 60 * 60 * 1000;
// A copy is handed out at most once per this window per URL. A navigation
// straight after one that opened from cache (a deploy the old copy cannot
// hydrate against, a reload to get out of something) goes to the network.
const INSTANT_REPEAT_MS = 30 * 1000;
// The fresh page is fetched this long after the copy was served, so it runs
// behind the page's own catch-up render (which is what updates the screen)
// instead of beside it, on a function that render has already woken.
const REVALIDATE_DELAY_MS = 8 * 1000;
const lastInstant = new Map();

// A warm request is a full server render of that section. A copy younger
// than this is kept as it is: warming every section on every open rendered
// the whole app behind each page load, on the same function instance the
// open page was still streaming from.
const WARM_FRESH_MS = 60 * 60 * 1000;

// Paths that are never served from here: the APIs carry their own tokens
// and return JSON a stale copy of would be wrong; auth and login must always
// reach the server.
const BYPASS = [/^\/api\//, /^\/auth\//, /^\/login(\/|$)/];

function bypassed(url) {
  const path = url.pathname.slice(BASE.length) || "/";
  return BYPASS.some((re) => re.test(path));
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      await ensureShell();
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keep = new Set([SHELL, PAGES, RSC, ASSETS]);
      for (const name of await caches.keys()) {
        if (!keep.has(name)) await caches.delete(name);
      }
      await self.clients.claim();
    })(),
  );
});

// The page asks for its sections to be cached ahead of a visit
// ({ type: "warm", urls: [...] }), so offline mode covers more than the one
// page that happened to be open when the connection went.
self.addEventListener("message", (event) => {
  const data = event.data;
  if (!data || data.type !== "warm" || !Array.isArray(data.urls)) return;
  event.waitUntil(warm(data.urls));
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET" || req.headers.has("range")) return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname !== BASE && !url.pathname.startsWith(`${BASE}/`)) return;
  const path = url.pathname.slice(BASE.length) || "/";
  if (bypassed(url)) return;

  if (req.mode === "navigate") {
    event.respondWith(page(event, req));
    return;
  }

  // Next's client router: an RSC payload for a soft navigation. Prefetches
  // are partial and speculative, so they are left to the network alone.
  if (req.headers.get("RSC") === "1") {
    if (req.headers.has("Next-Router-Prefetch")) return;
    event.respondWith(rsc(event, req, url));
    return;
  }

  if (path.startsWith("/_next/static/")) {
    event.respondWith(cacheFirst(event, req));
    return;
  }

  const dest = req.destination;
  if (
    dest === "image" ||
    dest === "font" ||
    dest === "style" ||
    dest === "script" ||
    path.startsWith("/_next/image")
  ) {
    event.respondWith(staleWhileRevalidate(event, req));
  }
});

// ---------------------------------------------------------------- strategies
//
// Every strategy returns the network response the moment it arrives and
// stores the copy via event.waitUntil. Never `await cache.put(res.clone())`
// before returning: a clone is a tee of the body stream, and WebKit (iOS
// Safari, the installed app) applies backpressure to the copy nobody is
// reading yet — with a large body (the /today RSC payload) the put waits for
// the page to read the original, the page waits for the put, and the
// request hangs for good. That was the bug behind "pull to refresh gets
// stuck" on the first release; Chromium buffers the tee and never showed it.

async function page(event, req) {
  const key = stripHash(req.url);
  // A reload asks for the server by definition; the cache is for opening.
  const reload = req.cache === "reload" || req.cache === "no-cache" || req.cache === "no-store";
  if (!reload) {
    const copy = await instantCopy(key);
    if (copy) {
      lastInstant.set(key, Date.now());
      // A remembered redirect is not re-fetched on every open: following it
      // is a full render of the page it points at, and that page is about
      // to revalidate itself.
      if (!isRedirect(copy) || ageOf(copy) > HOP_CHECK_MS) event.waitUntil(revalidate(key));
      return copy;
    }
  }
  try {
    const res = await fetch(req);
    // A navigation is fetched with redirect: "manual", so a server redirect
    // arrives here as an opaque one: no status, no Location, nothing to
    // keep. The browser follows it and the landed page comes through here
    // as its own navigation; the hop is learned separately.
    if (res.type === "opaqueredirect") event.waitUntil(learnHop(key));
    else event.waitUntil(keepPage(key, res.clone()));
    return res;
  } catch {
    const cache = await caches.open(PAGES);
    const cached = await cache.match(key, { ignoreVary: true });
    if (cached) return cached;
    return offlinePage();
  }
}

// The kept copy, if it is one the app may open on: present, served from
// here recently enough not to be a repeat, and under INSTANT_MAX_AGE_MS. A
// remembered redirect (see keepPage) is handed out as it is; the page it
// points at decides its own freshness on the navigation that follows.
async function instantCopy(key) {
  const last = lastInstant.get(key);
  if (last && Date.now() - last < INSTANT_REPEAT_MS) return null;
  const cache = await caches.open(PAGES);
  const cached = await cache.match(key, { ignoreVary: true });
  if (!cached) return null;
  if (isRedirect(cached)) return cached;
  if (ageOf(cached) > INSTANT_MAX_AGE_MS) return null;
  return cached;
}

function isRedirect(res) {
  return res.status >= 300 && res.status < 400;
}

// Milliseconds since the server rendered it; Infinity when it does not say.
function ageOf(res) {
  const date = Date.parse(res.headers.get("date") || "");
  return Number.isFinite(date) ? Date.now() - date : Infinity;
}

// The asked-for URL redirected. Fetch it again, following this time, so
// keepPage can see where it lands and remember the hop. Skipped while a
// recent hop is already kept: this is a second render of the landed page.
async function learnHop(key) {
  const cache = await caches.open(PAGES);
  const cached = await cache.match(key, { ignoreVary: true });
  if (cached && isRedirect(cached) && ageOf(cached) < HOP_CHECK_MS) return;
  await revalidate(key);
}

// Fetch the page again and replace the copy. After the copy was served, not
// instead of serving it: the screen is already drawn from the copy, and the
// page's own catch-up render (src/components/offline-mode.tsx) is what
// updates it.
async function revalidate(key) {
  await new Promise((resolve) => setTimeout(resolve, REVALIDATE_DELAY_MS));
  try {
    const res = await fetch(key, { credentials: "same-origin" });
    await keepPage(key, res);
  } catch {
    // Offline: the copy stands, and the next open tries again.
  }
}

// What a navigation's response leaves in the cache. Takes a response it may
// consume (page() passes a clone, revalidate() the response itself).
//
// A plain success is kept under the URL asked for. A success reached through
// a redirect (/kanban/ → /kanban) is kept under where it landed, and the asked-for
// URL remembers the hop as a redirect of its own, so the next open of it is
// two cache hits and never waits for the server. Only revalidate() gets
// here with a followed redirect (see page()). The login redirect is the
// one that is not remembered: it means signed out, so a copy of the page
// kept under that URL is dropped rather than shown to whoever opens the app
// next.
async function keepPage(key, res) {
  if (!res || !res.ok || res.type !== "basic") return;
  if (!res.redirected) {
    await store(PAGES, key, res, MAX_PAGES);
    await ensureShell();
    return;
  }
  const landed = new URL(res.url);
  if (landed.origin !== self.location.origin) return;
  if (bypassed(landed)) {
    await evict(PAGES, key);
    return;
  }
  const landedKey = stripHash(landed.href);
  // Rebuilt, not stored as fetched: a response that followed a redirect
  // remembers that it did, and the browser refuses one as the answer to a
  // navigation (whose redirect mode is "manual") — the open would fail
  // outright instead of coming from the cache.
  const landedCopy = new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  });
  await store(PAGES, landedKey, landedCopy, MAX_PAGES);
  // Response.redirect() would do, but it carries no Date, and the date is
  // how the hop's age is known (HOP_CHECK_MS).
  const hop = new Response(null, {
    status: 307,
    headers: { Location: landed.href, Date: new Date().toUTCString() },
  });
  await store(PAGES, key, hop, MAX_PAGES);
  await ensureShell();
}

async function rsc(event, req, url) {
  const key = rscKey(url);
  try {
    const res = await fetch(req);
    if (cacheable(res)) event.waitUntil(store(RSC, key, res.clone(), MAX_RSC));
    return res;
  } catch (e) {
    const cache = await caches.open(RSC);
    const cached = await cache.match(key, { ignoreVary: true });
    if (cached) return cached;
    // Let the router see the failure: it hard-navigates, which lands in
    // page() above and gets the cached HTML or the offline page.
    throw e;
  }
}

async function cacheFirst(event, req) {
  const cache = await caches.open(ASSETS);
  const cached = await cache.match(req, { ignoreVary: true });
  if (cached) return cached;
  const res = await fetch(req);
  if (cacheable(res)) event.waitUntil(store(ASSETS, req, res.clone(), MAX_ASSETS));
  return res;
}

async function staleWhileRevalidate(event, req) {
  const cache = await caches.open(ASSETS);
  const cached = await cache.match(req, { ignoreVary: true });
  const refresh = fetch(req)
    .then((res) => {
      if (cacheable(res)) event.waitUntil(store(ASSETS, req, res.clone(), MAX_ASSETS));
      return res;
    })
    .catch(() => null);
  if (cached) {
    // Keep the worker alive long enough for the background refresh to land.
    event.waitUntil(refresh);
    return cached;
  }
  const fresh = await refresh;
  if (fresh) return fresh;
  return new Response("", { status: 504, statusText: "Offline" });
}

// ---------------------------------------------------------------- helpers

// Put one entry and keep the cache under its cap. Always run under
// event.waitUntil, never awaited on the response path (see above).
async function store(name, key, res, max) {
  try {
    const cache = await caches.open(name);
    await cache.put(key, res);
    await trim(name, max);
  } catch {
    // Quota, or a response the Cache API refuses: the page already has its
    // copy, only the offline copy is missing.
  }
}

async function evict(name, key) {
  try {
    const cache = await caches.open(name);
    await cache.delete(key, { ignoreVary: true });
  } catch {
    // Nothing to drop, or nowhere to drop it from.
  }
}

// Only a real, same-origin, non-redirected success goes in: the login
// redirect is a 3xx, and following it would cache the login page under the
// URL of the page that was asked for.
function cacheable(res) {
  return res && res.ok && !res.redirected && res.type === "basic";
}

function stripHash(href) {
  const u = new URL(href);
  u.hash = "";
  return u.href;
}

// One entry per page, however the router salts the request.
function rscKey(url) {
  const u = new URL(url.href);
  u.searchParams.delete("_rsc");
  u.hash = "";
  return u.href;
}

async function ensureShell() {
  const cache = await caches.open(SHELL);
  if (await cache.match(OFFLINE_URL)) return;
  try {
    const res = await fetch(OFFLINE_URL, { credentials: "same-origin" });
    if (cacheable(res)) await cache.put(OFFLINE_URL, res);
  } catch {
    // Precaching is best-effort; page() retries it on the next success.
  }
}

async function offlinePage() {
  const cache = await caches.open(SHELL);
  const cached = await cache.match(OFFLINE_URL);
  if (cached) return cached;
  return new Response(
    "<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width'>" +
      "<title>Tiny Workshop Kanban</title><body style='font:16px system-ui;padding:3rem 1.5rem'>" +
      "<p>You're offline and the board hasn't been cached yet.</p>",
    { status: 503, headers: { "Content-Type": "text/html; charset=utf-8" } },
  );
}

// One page at a time, and only the ones whose copy is missing or older than
// WARM_FRESH_MS (the Date header is the server's clock at render time). The
// page that asked is never in the list — it was just rendered and cached by
// page() on the way past.
async function warm(urls) {
  const cache = await caches.open(PAGES);
  for (const href of urls) {
    try {
      const url = new URL(href, self.location.origin);
      if (url.origin !== self.location.origin) continue;
      const key = stripHash(url.href);
      if (await isFresh(cache, key)) continue;
      const res = await fetch(url.href, { credentials: "same-origin" });
      if (cacheable(res)) await cache.put(key, res);
    } catch {
      // Offline already, or the page errored: nothing to keep.
    }
  }
  await trim(PAGES, MAX_PAGES);
}

async function isFresh(cache, key) {
  const cached = await cache.match(key, { ignoreVary: true });
  if (!cached) return false;
  const date = Date.parse(cached.headers.get("date") || "");
  return Number.isFinite(date) && Date.now() - date < WARM_FRESH_MS;
}

// Cache.keys() comes back in insertion order, so dropping from the front is
// dropping the oldest. Re-putting a URL moves it to the back.
async function trim(name, max) {
  const cache = await caches.open(name);
  const keys = await cache.keys();
  const excess = keys.length - max;
  for (let i = 0; i < excess; i++) await cache.delete(keys[i]);
}
