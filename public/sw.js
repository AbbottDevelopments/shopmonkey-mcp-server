// Makes the page installable as a phone app. It does not cache anything: every request goes to the server as normal,
// so techs and advisors always see live Shopmonkey data.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {});
