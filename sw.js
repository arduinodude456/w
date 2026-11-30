// Service-Worker: setzt mehrteilige Byte-Videos (z.B. Film.mp4.001, .002 ...) zur Laufzeit virtuell zusammen.
// Der Player lädt /__wstream/<id>; der Worker beantwortet Range-Anfragen, indem er nur die benötigten
// Bytes aus den passenden Teilen per Range-Request nachlädt. Dadurch startet das Video sofort und
// Springen funktioniert ohne vorheriges Herunterladen oder Zusammensetzen.
const streams = new Map();

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('message', e => {
  const d = e.data;
  if (d && d.type === 'reg') {
    let off = 0;
    const parts = d.parts.map(p => { const o = { url: p.url, size: p.size, start: off }; off += p.size; return o; });
    streams.set(d.id, { parts, total: off, mime: d.mime || 'video/mp4' });
    if (e.ports && e.ports[0]) e.ports[0].postMessage('ok');
  }
});

self.addEventListener('fetch', e => {
  const u = new URL(e.request.url), m = u.pathname.match(/\/__wstream\/([^/]+)$/);
  if (!m) return;
  e.respondWith(serve(e.request, streams.get(decodeURIComponent(m[1]))));
});

async function serve(req, s) {
  if (!s) return new Response('unbekannter Stream', { status: 404 });
  const rg = /bytes=(\d*)-(\d*)/.exec(req.headers.get('range') || '');
  let a = 0, b = s.total - 1;
  if (rg) { if (rg[1] !== '') a = +rg[1]; if (rg[2] !== '') b = Math.min(+rg[2], s.total - 1); if (rg[1] === '' && rg[2] !== '') { a = Math.max(0, s.total - +rg[2]); b = s.total - 1; } }
  if (a > b || a >= s.total) return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + s.total } });
  // Große Anfragen kappen, damit der Browser in Häppchen nachfragt (schneller Start, weniger Verschwendung)
  const CAP = 8 * 1024 * 1024;
  if (b - a + 1 > CAP) b = a + CAP - 1;
  const jobs = [];
  for (const p of s.parts) {
    const ps = p.start, pe = p.start + p.size - 1;
    if (pe < a || ps > b) continue;
    const from = Math.max(a, ps) - ps, to = Math.min(b, pe) - ps;
    jobs.push(fetch(p.url, { headers: { Range: `bytes=${from}-${to}` } }).then(r => {
      if (r.status === 206) return r.arrayBuffer();
      if (r.status === 200) return r.arrayBuffer().then(buf => buf.slice(from, to + 1)); // Server ignoriert Range
      throw new Error('Teil nicht ladbar');
    }));
  }
  try {
    const bufs = await Promise.all(jobs);
    return new Response(new Blob(bufs), { status: 206, headers: {
      'Content-Type': s.mime, 'Accept-Ranges': 'bytes', 'Content-Length': String(b - a + 1),
      'Content-Range': `bytes ${a}-${b}/${s.total}`, 'Cache-Control': 'no-store' } });
  } catch (err) { return new Response('Fehler', { status: 502 }); }
}
