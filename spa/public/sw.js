// The service worker exists to make the admin page installable and quick to
// open. It is not an offline mode: everything the page shows comes from the
// API, and the API sits behind Cloudflare Access.
//
// So the page's own files are cached and nothing under /api/ ever is, or is
// even intercepted. No credential lives here: the Access cookie is the
// browser's.

// Bumped whenever what is cached changes shape; old caches go on activate.
const VERSION = 'v1'
const SHELL = `share-shell-${VERSION}`
const ASSETS = `share-assets-${VERSION}`

const SHELL_URLS = ['./', './manifest.webmanifest', './icon-192.png']

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL)
      // A missing entry must not fail the install, so each is added on its own.
      .then((cache) => Promise.all(SHELL_URLS.map((u) => cache.add(u).catch(() => {}))))
      .then(() => self.skipWaiting()),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== SHELL && k !== ASSETS).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  )
})

self.addEventListener('fetch', (event) => {
  const req = event.request
  if (req.method !== 'GET') return

  const url = new URL(req.url)
  if (url.origin !== self.location.origin) return
  if (url.pathname.startsWith('/api/')) return

  // Build files carry a content hash, so a hit is always right.
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      caches.match(req).then(
        (hit) =>
          hit ||
          fetch(req).then((res) => {
            if (res.ok) {
              const copy = res.clone()
              caches.open(ASSETS).then((c) => c.put(req, copy))
            }
            return res
          }),
      ),
    )
    return
  }

  // The page itself, including when another app shares a link to it
  // (/?url=...): the network first, so a deploy is picked up and an expired
  // Access session reaches its login, and the cached page only when there is
  // no network at all. The cached copy is the bare page; the page reads what
  // was shared from its own address.
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok && url.search === '') {
            const copy = res.clone()
            caches.open(SHELL).then((c) => c.put('./', copy))
          }
          return res
        })
        .catch(() => caches.match('./').then((hit) => hit || Response.error())),
    )
  }
})
