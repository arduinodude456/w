// Service-Worker: setzt mehrteilige Byte-Videos zur Laufzeit virtuell zusammen.
// Blockweises Streaming: 4-MB-Blöcke werden parallel geladen, zwischengespeichert und vorausgeladen.
const streams = new Map();
const B = 2 * 1024 * 1024, AHEAD = 8, KEEP = 80;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('message', e => {
  const d = e.data;
  if (d && d.type === 'reg') {
    e.waitUntil((async () => {
      make(d.id, d);
      try { await (await caches.open('w-meta')).put('/__meta/' + d.id, new Response(JSON.stringify(d))); } catch (x) {}
      if (e.ports && e.ports[0]) e.ports[0].postMessage('ok');
    })());
  }
});

function make(id, d) {
  let off = 0;
  const parts = d.parts.map(p => { const o = { url: p.url, size: p.size, start: off }; off += p.size; return o; });
  const s = { parts, total: off, mime: d.mime || 'video/mp4', cache: new Map() };
  streams.set(id, s); return s;
}
// Der Worker kann vom Browser jederzeit beendet werden und verliert dann den Speicher → Layout aus dem Cache wiederherstellen
async function get(id) {
  if (streams.has(id)) return streams.get(id);
  try { const r = await (await caches.open('w-meta')).match('/__meta/' + id); if (r) return make(id, await r.json()); } catch (x) {}
  return null;
}

self.addEventListener('fetch', e => {
  const m = new URL(e.request.url).pathname.match(/\/__wstream\/([^/]+)$/);
  if (!m) return;
  const id = m[1]; // bewusst NICHT dekodieren: die Seite registriert den Stream unter dem kodierten Namen
  e.respondWith(get(id).then(s => serve(e.request, s)));
});

function block(s, k) {
  if (s.cache.has(k)) return s.cache.get(k);
  const a = k * B, b = Math.min(a + B, s.total) - 1;
  const jobs = [];
  for (const p of s.parts) {
    const pe = p.start + p.size - 1;
    if (pe < a || p.start > b) continue;
    const from = Math.max(a, p.start) - p.start, to = Math.min(b, pe) - p.start;
    jobs.push(fetch(p.url, { headers: { Range: `bytes=${from}-${to}` } }).then(async r => {
      if (r.status === 206) return new Uint8Array(await r.arrayBuffer());
      if (r.status === 200) return new Uint8Array(await r.arrayBuffer()).subarray(from, to + 1);
      throw new Error('http ' + r.status);
    }));
  }
  const pr = Promise.all(jobs).then(arr => {
    const out = new Uint8Array(b - a + 1); let o = 0;
    for (const x of arr) { out.set(x, o); o += x.length; }
    return out;
  });
  pr.catch(() => s.cache.delete(k));
  s.cache.set(k, pr);
  while (s.cache.size > KEEP) s.cache.delete(s.cache.keys().next().value);
  return pr;
}

async function serve(req, s) {
  if (!s) return new Response('unbekannter Stream', { status: 404 });
  const rg = /bytes=(\d*)-(\d*)/.exec(req.headers.get('range') || '');
  let a = 0, b = s.total - 1;
  if (rg) {
    if (rg[1] !== '') a = +rg[1];
    if (rg[2] !== '') b = Math.min(+rg[2], s.total - 1);
    if (rg[1] === '' && rg[2] !== '') { a = Math.max(0, s.total - +rg[2]); b = s.total - 1; }
  }
  if (a > b || a >= s.total) return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + s.total } });
  b = Math.min(b, a + 16 * B - 1);
  const k0 = Math.floor(a / B), k1 = Math.floor(b / B);
  let k = k0;
  // Antwort wird gestreamt: jeder Block geht an den Player, sobald er da ist (kein Warten auf die ganze Antwort)
  const body = new ReadableStream({
    async pull(ctl) {
      if (k > k1) return ctl.close();
      for (let i = 0; i <= AHEAD; i++) if ((k + i) * B < s.total) block(s, k + i).catch(() => {}); // Vorausladen
      try {
        const u = await block(s, k), bs = k * B;
        ctl.enqueue(u.subarray(Math.max(a, bs) - bs, Math.min(b, bs + u.length - 1) - bs + 1));
        k++;
      } catch (err) { ctl.error(err); }
    }
  });
  return new Response(body, { status: 206, headers: {
    'Content-Type': s.mime, 'Accept-Ranges': 'bytes', 'Content-Length': String(b - a + 1),
    'Content-Range': `bytes ${a}-${b}/${s.total}`, 'Cache-Control': 'no-store' } });
}
