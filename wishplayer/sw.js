// 影片串流：<video> 不能自己帶授權標頭，由這裡代為向 Google 雲端硬碟要分段資料
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(clients.claim()));
let token = null;
const KEY = 'token';
self.addEventListener('message', e => {
  token = e.data.token;
  e.waitUntil(caches.open('wp-auth').then(c => token ? c.put(KEY, new Response(token)) : c.delete(KEY)));
});
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (url.origin === location.origin && url.pathname.endsWith('/wishplayer/media')) e.respondWith(media(e.request, url));
});
async function media(request, url) {
  token = token || await (await caches.open('wp-auth')).match(KEY).then(r => r?.text());
  const size = Number(url.searchParams.get('size'));
  const m = /bytes=(\d*)-(\d*)/.exec(request.headers.get('range') || '');
  let start = m && m[1] ? Number(m[1]) : 0;
  let end = m && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  if (m && !m[1] && m[2]) { start = Math.max(0, size - Number(m[2])); end = size - 1; }
  const upstream = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(url.searchParams.get('id'))}?alt=media&supportsAllDrives=true`,
    { headers: { Authorization: 'Bearer ' + token, Range: `bytes=${start}-${end}` } });
  if (!upstream.ok) return new Response('', { status: upstream.status });
  const headers = { 'Content-Type': url.searchParams.get('type') || 'video/mp4', 'Accept-Ranges': 'bytes' };
  if (upstream.status !== 206) return new Response(upstream.body, { status: 200, headers: { ...headers, 'Content-Length': size } });
  return new Response(upstream.body, { status: 206, headers: { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 } });
}
