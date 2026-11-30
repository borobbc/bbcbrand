// BBC BRAND — минимальный service worker для установки сайта как приложения.
// Ничего не кэширует: сайт всегда открывается свежим.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {});
