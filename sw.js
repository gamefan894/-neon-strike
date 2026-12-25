const CACHE = 'neon-strike-v21';
const CORE = [
  './', './index.html', './manifest.json',
  './icon-192.png', './icon-512.png', './icon-maskable-512.png',
  './apple-touch-icon.png', './favicon-32.png', './favicon.ico',
  './textures.js', './sounds.js', './three.module.js',
  './GLTFLoader.js', './BufferGeometryUtils.js', './SkeletonUtils.js', './swat.glb',
  './btn-fire.svg', './btn-jump.svg', './btn-crouch.svg',
  './btn-reload.svg', './btn-aim.svg', './btn-dash.svg',
  './btn-grenade.svg', './btn-pause.svg', './btn-joystick.svg'
];

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(CACHE).then(c => c.addAll(CORE)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', e => {
  e.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)));
      await self.clients.claim();
      // 新版本激活后主动刷新所有窗口，避免 TWA/PWA 停留在旧的 index.html
      const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of clients) {
        try { await client.navigate(client.url); } catch (err) { /* 忽略 */ }
      }
    })()
  );
});

self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  if (url.origin !== location.origin) return;

  // 页面导航：网络优先，离线回退缓存，避免卡在旧 index.html
  if (e.request.mode === 'navigate') {
    // 强制绕过 GitHub Pages 的 HTTP 缓存（max-age=600），否则更新后最多会晚 10 分钟才生效
    e.respondWith(
      fetch(e.request, { cache: 'no-store' }).then(res => {
        const copy = res.clone();
        caches.open(CACHE).then(c => c.put(e.request, copy));
        return res;
      }).catch(() => caches.match('./index.html'))
    );
    return;
  }

  // 同源静态资源：缓存优先 + 后台更新
  e.respondWith(
    caches.match(e.request).then(cached => {
      const network = fetch(e.request).then(res => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then(c => c.put(e.request, copy));
        }
        return res;
      }).catch(() => cached);
      return cached || network;
    })
  );
});
