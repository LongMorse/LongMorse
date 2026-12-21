// LongMorse Service Worker
// Caches ONLY the PWA app shell (longmorse-shell-<version>) and plugin worker bundles
// (longmorse-workers) with strict redirect, HTTP-status, and MIME guards.

const SHELL_CACHE = "longmorse-shell-dev";
const WORKERS_CACHE = "longmorse-workers";

const SHELL_URLS = [
  "./",
  "./index.html",
  "./styles.css",
  "./manifest.webmanifest",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/icon-maskable-512.png",
  "./help/en.json",
  "./js/main.js",
  "./js/core/constants.js",
  "./js/core/types.js",
  "./js/core/morse.js",
  "./js/core/sentences.js",
  "./js/core/scheduler.js",
  "./js/core/wav.js",
  "./js/core/abbreviations.js",
  "./js/core/i18n.js",
  "./js/core/locales/en.js",
  "./js/core/locales/es.js",
  "./js/core/timeline.js",
  "./js/core/playback.js",
  "./js/core/remote_catalog.js",
  "./js/core/storage.js",
  "./js/core/threads.js",
  "./js/core/sync_diff.js",
  "./js/adapters/audio-engine.js",
  "./js/adapters/web-audio-engine.js",
  "./js/adapters/wav-audio-engine.js",
  "./js/adapters/wake-lock.js",
  "./js/adapters/idb.js",
  "./js/adapters/worker_host.js",
  "./js/adapters/http_client.js",
  "./js/adapters/local_import.js",
  "./js/ui/source_settings_renderer.js",
  "./js/ui/source_browse_controls.js",
  "./js/ui/player_view.js",
  "./js/ui/drawer_nav.js",
  "./js/ui/help_renderer.js",
  "./js/ui/settings_drawer.js",
  "./js/ui/threads_modal.js",
  "./js/ui/location_picker.js",
  "./js/ui/app.js",
];

function canonicalizeSwPath(rawPathname) {
  if (typeof rawPathname !== "string" || rawPathname === "") return null;
  const stripped = rawPathname.split(/[?#]/, 1)[0];
  if (!stripped) return null;
  let cur = stripped;
  for (let i = 0; i < 3; i++) {
    let next;
    try {
      next = decodeURIComponent(cur);
    } catch {
      return null;
    }
    if (next === cur) break;
    cur = next;
  }
  if (cur.includes("%") || cur.includes("?") || cur.includes("#")) {
    return null;
  }
  const stack = [];
  for (const seg of cur.replace(/\\/g, "/").split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      stack.pop();
      continue;
    }
    stack.push(seg);
  }
  return ("/" + stack.join("/")).toLowerCase();
}

function shouldBypassCache(rawPathname) {
  const pathname = canonicalizeSwPath(rawPathname);
  if (pathname === null) return true;
  if (pathname === "/healthz") return true;
  if (pathname === "/auth" || pathname.startsWith("/auth/")) return true;
  if (pathname === "/api" || pathname.startsWith("/api/")) return true;
  if (pathname === "/admin" || pathname.startsWith("/admin/")) return true;
  if (/^\/plugins\/[^/]+\/(api|auth)(\/|$)/.test(pathname)) return true;
  return false;
}

function isWorkerBundlePath(pathname) {
  return /^\/plugins\/[^/]+\/(?:worker[^/]*|assets(\/|$))/.test(pathname);
}

function isCacheableShellResponse(response) {
  if (!response || !response.ok || response.redirected || response.status !== 200) {
    return false;
  }
  const cc =
    (response.headers &&
      typeof response.headers.get === "function" &&
      response.headers.get("cache-control")) ||
    "";
  for (const part of cc.split(",")) {
    const dir = part.trim().toLowerCase();
    if (dir === "no-store" || dir === "private" || dir.startsWith("private=")) {
      return false;
    }
  }
  return true;
}

function isValidWorkerResponse(pathname, response) {
  if (!isCacheableShellResponse(response)) return false;
  const ct = (response.headers && response.headers.get("content-type")) || "";
  const mime = ct.split(";")[0].trim().toLowerCase();
  if (pathname.endsWith(".wasm")) {
    return mime === "application/wasm";
  }
  if (pathname.endsWith(".js") || pathname.endsWith(".mjs")) {
    return (
      mime === "application/javascript" ||
      mime === "text/javascript" ||
      mime === "application/x-javascript"
    );
  }
  return true;
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then(async (cache) => {
      await Promise.all(
        SHELL_URLS.map(async (url) => {
          try {
            const resp = await fetch(url, { cache: "reload" });
            if (isCacheableShellResponse(resp)) {
              await cache.put(url, resp);
            }
          } catch {
            // Best-effort per shell file during offline install.
          }
        })
      );
    }).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k.startsWith("longmorse-shell-") && k !== SHELL_CACHE)
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (!req || req.method !== "GET") return;

  let url;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }

  if (url.origin !== self.location.origin) return;
  if (shouldBypassCache(url.pathname)) return;

  if (isWorkerBundlePath(url.pathname)) {
    event.respondWith(
      caches.open(WORKERS_CACHE).then(async (cache) => {
        const cached = await cache.match(req);
        if (cached && isValidWorkerResponse(url.pathname, cached)) {
          return cached;
        }
        const netResp = await fetch(req.url, {
          cache: "no-cache",
          credentials: "same-origin",
        });
        if (isValidWorkerResponse(url.pathname, netResp)) {
          await cache.put(req, netResp.clone());
        }
        return netResp;
      })
    );
    return;
  }

  event.respondWith(
    caches.open(SHELL_CACHE).then(async (cache) => {
      const cached = await cache.match(req);
      if (cached) {
        return cached;
      }
      try {
        const netResp =
          req.mode === "navigate"
            ? await fetch(req)
            : await fetch(req.url, {
                cache: "no-cache",
                credentials: "same-origin",
              });
        if (isCacheableShellResponse(netResp)) {
          await cache.put(req, netResp.clone());
        }
        return netResp;
      } catch (err) {
        if (req.mode === "navigate") {
          const fallback = await cache.match("./index.html");
          if (fallback) return fallback;
        }
        throw err;
      }
    })
  );
});
