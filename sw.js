// Service-Worker: setzt mehrteilige Byte-Videos (Film.mp4.001, .002 ...) zur Laufzeit virtuell zusammen.
// Jedes Teil wird höchstens einmal abgerufen (große Teile in 4-MB-Stücken), mit begrenzter Parallelität,
// automatischen Wiederholungen und Vorausladen. Die Antwort an den Player wird gestreamt.
const streams = new Map();
const C = 4 * 1024 * 1024, AHEAD_BYTES = 24 * 1024 * 1024, AHEAD_MAX = 16, KEEP_BYTES = 160 * 1024 * 1024, PAR = 10;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('message', e => {
  const d = e.data;
  if (d && d.type === 'reg') {
    e.waitUntil((async () => {
      if (!streams.has(d.id)) make(d.id, d);
      warm(streams.get(d.id)); // Anfang und Ende (dort liegen oft die MP4-Metadaten) schon laden, bevor der Player fragt
      try { await (await caches.open('w-meta')).put('/__meta/' + d.id, new Response(JSON.stringify(d))); } catch (x) {}
      if (e.ports && e.ports[0]) e.ports[0].postMessage('ok');
    })());
  }
});

function make(id, d) {
  const chunks = []; let off = 0;
  for (const p of d.parts) {
    if (p.size <= C) { chunks.push({ url: p.url, from: 0, to: p.size - 1, whole: true, start: off, len: p.size }); }
    else for (let f = 0; f < p.size; f += C) { const t = Math.min(f + C, p.size) - 1; chunks.push({ url: p.url, from: f, to: t, whole: false, start: off + f, len: t - f + 1 }); }
    off += p.size;
  }
  const s = { chunks, total: off, mime: d.mime || 'video/mp4', cache: new Map(), bytes: 0 };
  streams.set(id, s); return s;
}
async function get(id) {
  if (streams.has(id)) return streams.get(id);
  try { const r = await (await caches.open('w-meta')).match('/__meta/' + id); if (r) return make(id, await r.json()); } catch (x) {}
  return null;
}

// Begrenzte Parallelität (zu viele gleichzeitige Anfragen werden von GitHub gedrosselt)
let running = 0; const queue = [];
function next() { while (running < PAR && queue.length) queue.shift()(); }
function lim(fn, urgent) {
  return new Promise((res, rej) => {
    const t = () => { running++; fn().then(res, rej).finally(() => { running--; next(); }); };
    urgent ? queue.unshift(t) : queue.push(t); next();
  });
}
const wait = ms => new Promise(r => setTimeout(r, ms));

async function load(c) {
  let last;
  for (let a = 0; a < 4; a++) {
    try {
      const r = await fetch(c.url, c.whole ? undefined : { headers: { Range: `bytes=${c.from}-${c.to}` } });
      if (r.status === 206 || (r.status === 200 && c.whole)) { const u = new Uint8Array(await r.arrayBuffer()); if (u.length === c.len) return u; last = new Error('Länge ' + u.length + ' statt ' + c.len); }
      else if (r.status === 200) return new Uint8Array(await r.arrayBuffer()).subarray(c.from, c.to + 1);
      else last = new Error('HTTP ' + r.status);
    } catch (e) { last = e; }
    await wait(500 * Math.pow(2, a)); // 0,5 s, 1 s, 2 s, 4 s
  }
  throw last;
}

function chunk(s, i, urgent) {
  const hit = s.cache.get(i); if (hit) return hit.p;
  const c = s.chunks[i], ent = { p: null, len: c.len };
  ent.p = lim(() => load(c), urgent);
  ent.p.then(() => { s.bytes += c.len; evict(s, i); }, () => s.cache.delete(i));
  s.cache.set(i, ent);
  return ent.p;
}
function evict(s, keep) {
  for (const [k, e] of s.cache) { if (s.bytes <= KEEP_BYTES) break; if (k === keep) continue; s.cache.delete(k); s.bytes -= e.len; }
}
function warm(s) {
  const W = 8 * 1024 * 1024; let b = 0;
  for (let i = 0; i < s.chunks.length && b < W; i++) { b += s.chunks[i].len; chunk(s, i, true).catch(() => {}); }
  b = 0;
  for (let i = s.chunks.length - 1; i >= 0 && b < W; i--) { b += s.chunks[i].len; chunk(s, i, true).catch(() => {}); }
}
function find(s, x) { // letzter Chunk mit start <= x
  let lo = 0, hi = s.chunks.length - 1;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (s.chunks[m].start <= x) lo = m; else hi = m - 1; }
  return lo;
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
  b = Math.min(b, a + 32 * 1024 * 1024 - 1);
  let k = find(s, a);
  const body = new ReadableStream({
    async pull(ctl) {
      const c = s.chunks[k];
      if (!c || c.start > b) return ctl.close();
      let ahead = 0;
      for (let j = k + 1; j < s.chunks.length && ahead < AHEAD_BYTES && j - k <= AHEAD_MAX; j++) { ahead += s.chunks[j].len; chunk(s, j, false).catch(() => {}); }
      try {
        const u = await chunk(s, k, true);
        ctl.enqueue(u.subarray(Math.max(a, c.start) - c.start, Math.min(b, c.start + u.length - 1) - c.start + 1));
        k++;
      } catch (err) { ctl.error(err); }
    }
  });
  return new Response(body, { status: 206, headers: {
    'Content-Type': s.mime, 'Accept-Ranges': 'bytes', 'Content-Length': String(b - a + 1),
    'Content-Range': `bytes ${a}-${b}/${s.total}`, 'Cache-Control': 'no-store' } });
}

self.addEventListener('fetch', e => {
  const m = new URL(e.request.url).pathname.match(/\/__wstream\/([^/]+)$/);
  if (!m) return;
  const id = m[1]; // bewusst NICHT dekodieren: die Seite registriert den Stream unter dem kodierten Namen
  e.respondWith(get(id).then(s => serve(e.request, s)));
});
