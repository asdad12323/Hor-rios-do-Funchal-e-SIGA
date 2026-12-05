// Converte os GTFS (Horários do Funchal + SIGA) em JSON leve para a pasta data/
// Uso:  node tools/build-gtfs.js <pasta-hf> <pasta-siga> [pasta-saida]
// Cada pasta tem de ter os ficheiros com os nomes normais: agency.txt, routes.txt, trips.txt,
// stop_times.txt, stops.txt, shapes.txt, calendar_dates.txt
// Do feed SIGA só entram a CAM (agency 3) e a Rodoeste (agency 2): a agency 1 é o próprio Horários do Funchal.
const fs = require('fs'), path = require('path'), readline = require('readline');
const [HF, SIGA, OUT = path.join(__dirname, '..', 'data')] = process.argv.slice(2);
if (!HF || !SIGA) { console.error('Uso: node tools/build-gtfs.js <pasta-hf> <pasta-siga> [saida]'); process.exit(1); }

function parseLine(s) { // CSV com aspas
  const o = []; let c = '', q = false;
  for (let i = 0; i < s.length; i++) { const ch = s[i];
    if (q) { if (ch === '"') { if (s[i + 1] === '"') { c += '"'; i++; } else q = false; } else c += ch; }
    else if (ch === '"') q = true; else if (ch === ',') { o.push(c); c = ''; } else c += ch; }
  o.push(c); return o; }
async function each(file, fn) {
  const rl = readline.createInterface({ input: fs.createReadStream(file, 'utf8'), crlfDelay: Infinity });
  let h = null;
  for await (let l of rl) { if (!h) { h = parseLine(l.replace(/^\uFEFF/, '')); continue; } if (!l) continue;
    const v = parseLine(l), r = {}; for (let i = 0; i < h.length; i++) r[h[i]] = v[i] || ''; fn(r); } }
const sec = s => { const [h, m, x] = s.split(':').map(Number); return h * 3600 + m * 60 + (x || 0); };
const e5 = n => Math.round(n * 1e5);
const clean = s => s.replace(/\s+/g, ' ').trim();

// Douglas-Peucker (tolerância em metros)
function simplify(pts, tol) {
  if (pts.length < 3) return pts; const k = Math.cos(32.7 * Math.PI / 180), keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) { const [a, b] = stack.pop(); let mx = 0, mi = -1;
    const ax = pts[a][1] * k * 111320, ay = pts[a][0] * 111320, bx = pts[b][1] * k * 111320, by = pts[b][0] * 111320, dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy;
    for (let i = a + 1; i < b; i++) { const px = pts[i][1] * k * 111320, py = pts[i][0] * 111320;
      let t = L ? ((px - ax) * dx + (py - ay) * dy) / L : 0; t = Math.max(0, Math.min(1, t));
      const d = Math.hypot(px - (ax + t * dx), py - (ay + t * dy)); if (d > mx) { mx = d; mi = i; } }
    if (mx > tol && mi > 0) { keep[mi] = 1; stack.push([a, mi], [mi, b]); } }
  return pts.filter((_, i) => keep[i]); }
const near = (p, q) => Math.hypot((p[0] - q[0]) * 111320, (p[1] - q[1]) * 111320 * 0.84);
const top = m => [...m.entries()].sort((a, b) => b[1] - a[1])[0][0];

const OPS = { hf: { name: 'Horários do Funchal', color: '#FBB900' }, cam: { name: 'CAM', color: '#E4572E' }, rod: { name: 'Rodoeste', color: '#0E7C86' } };

(async () => {
  fs.rmSync(OUT, { recursive: true, force: true }); fs.mkdirSync(path.join(OUT, 'l'), { recursive: true });
  const stops = {}, days = {}, feeds = [];

  // ---- paragens: SIGA é a lista completa; a do HF dá o nº público (stop_code) e o nome oficial
  await each(path.join(SIGA, 'stops.txt'), r => { stops[r.stop_id] = [r.stop_code || r.stop_id, clean(r.stop_name), +(+r.stop_lat).toFixed(5), +(+r.stop_lon).toFixed(5)]; });
  await each(path.join(HF, 'stops.txt'), r => { stops[r.stop_id] = [r.stop_code || r.stop_id, clean(r.stop_name_public || r.stop_name).replace(/\s*\([^)]*\)\s*$/, ''), +(+r.stop_lat).toFixed(5), +(+r.stop_lon).toFixed(5)]; });

  const lines = [];
  for (const feed of [{ dir: HF, ops: { 1: 'hf' }, pre: 'hf_' }, { dir: SIGA, ops: { 2: 'rod', 3: 'cam' }, pre: '' }]) {
    const d = feed.dir, routes = new Map(), lineOfRoute = new Map(), lineInfo = new Map();
    await each(path.join(d, 'routes.txt'), r => {
      const op = feed.ops[r.agency_id]; if (!op) return;
      const short = clean(r.line_short_name || r.route_short_name), key = op + ':' + (op === 'hf' ? String(parseInt(short, 10)) : short);
      lineOfRoute.set(r.route_id, key);
      let L = lineInfo.get(key);
      if (!L) lineInfo.set(key, L = { key, op, short, num: op === 'hf' ? short : short, name: '', color: '', pdf: '' });
      const suffix = r.route_id.split('_').pop().slice(short.length); // 'BI' em op3_505_505BI
      let nm = clean(r.line_long_name || r.route_long_name); if (op !== 'hf' && suffix && nm.endsWith(suffix)) nm = nm.slice(0, -suffix.length);
      if (!L.name || /I$/.test(r.route_id)) L.name = nm || L.name;
      if (r.route_color) L.color = '#' + r.route_color; if (r.route_url) L.pdf = r.route_url;
    });
    const trips = new Map(); // trip_id -> {line, svc, dir, head, shape}
    await each(path.join(d, 'trips.txt'), r => { const line = lineOfRoute.get(r.route_id); if (line) trips.set(r.trip_id, { line, svc: feed.pre + r.service_id, dir: r.direction_id, head: clean(r.trip_headsign || r.pattern_short_name || '').replace(/\s*\|\s*/g, ' · '), shape: r.shape_id, st: [], t: [] }); });
    await each(path.join(d, 'stop_times.txt'), r => { const t = trips.get(r.trip_id); if (!t) return; t.st.push(+r.stop_sequence); t.t.push([r.stop_id, sec(r.arrival_time || r.departure_time)]); });
    await each(path.join(d, 'calendar_dates.txt'), r => { if (r.exception_type !== '1') return; (days[r.date] ||= new Set()).add(feed.pre + r.service_id); });

    // formas usadas
    const used = new Set([...trips.values()].map(t => t.shape)), shapes = new Map();
    await each(path.join(d, 'shapes.txt'), r => { if (!used.has(r.shape_id)) return; let a = shapes.get(r.shape_id); if (!a) shapes.set(r.shape_id, a = []); a.push([+r.shape_pt_sequence, +r.shape_pt_lat, +r.shape_pt_lon]); });
    for (const [k, a] of shapes) { a.sort((x, y) => x[0] - y[0]); shapes.set(k, simplify(a.map(p => [p[1], p[2]]), 6)); }

    // agrupar por linha -> percursos (sequência de paragens)
    const byLine = new Map();
    for (const t of trips.values()) { if (t.t.length < 2) continue;
      const ord = t.t.map((x, i) => [t.st[i], x]).sort((a, b) => a[0] - b[0]).map(x => x[1]); // por stop_sequence
      const seq = ord.map(x => x[0]).join(','); let P = byLine.get(t.line); if (!P) byLine.set(t.line, P = new Map());
      let p = P.get(seq); if (!p) P.set(seq, p = { seq, ids: ord.map(x => x[0]), dir: t.dir, heads: new Map(), shapes: new Map(), trips: [] });
      p.heads.set(t.head, (p.heads.get(t.head) || 0) + 1); p.shapes.set(t.shape, (p.shapes.get(t.shape) || 0) + 1);
      p.trips.push({ svc: t.svc, start: ord[0][1], off: ord.map(x => x[1] - ord[0][1]) }); }

    for (const [key, P] of byLine) {
      const L = lineInfo.get(key), sv = [], svIdx = new Map(), patterns = [];
      for (const p of P.values()) {
        const shape = shapes.get(top(p.shapes)) || [], tm = [], tmIdx = new Map();
        // índice da forma mais próximo de cada paragem (avançando sempre)
        let from = 0; const si = p.ids.map(id => { const s = stops[id]; if (!s || !shape.length) return 0; let best = from, bd = 1e9;
          for (let i = from; i < shape.length; i++) { const dd = near([s[2], s[3]], shape[i]); if (dd < bd) { bd = dd; best = i; } } from = best; return best; });
        const tr = p.trips.sort((a, b) => a.start - b.start).map(x => {
          const k = x.off.join(','); let ti = tmIdx.get(k); if (ti == null) { ti = tm.length; tmIdx.set(k, ti); tm.push(x.off); }
          let s = svIdx.get(x.svc); if (s == null) { s = sv.length; svIdx.set(x.svc, s); sv.push(x.svc); } return [s, x.start, ti]; });
        // forma em inteiros (1e-5 grau), a 1.ª absoluta e as seguintes em diferenças
        let pa = 0, po = 0; const flat = []; for (const [la, lo] of shape) { const a = e5(la), o = e5(lo); flat.push(a - pa, o - po); pa = a; po = o; }
        patterns.push({ h: top(p.heads), d: +p.dir || 0, s: p.ids, sh: flat, si, tm, t: tr });
      }
      patterns.sort((a, b) => b.t.length - a.t.length);
      const file = key.replace(':', '-') + '.json';
      fs.writeFileSync(path.join(OUT, 'l', file), JSON.stringify({ key, sv, p: patterns }));
      lines.push({ id: key, op: L.op, short: L.short, num: L.num, name: L.name, color: L.color || OPS[L.op].color, pdf: L.pdf || null, trips: patterns.reduce((n, p) => n + p.t.length, 0) });
    }
    const fi = fs.readFileSync(path.join(d, 'feed_info.txt'), 'utf8').split(/\r?\n/); const h = parseLine(fi[0]), v = parseLine(fi[1] || '');
    feeds.push({ publisher: v[h.indexOf('feed_publisher_name')], start: v[h.indexOf('feed_start_date')], end: v[h.indexOf('feed_end_date')], version: v[h.indexOf('feed_version')] });
    console.log(feed.dir, 'linhas:', byLine.size, 'viagens:', trips.size);
  }
  lines.sort((a, b) => a.short.localeCompare(b.short, 'pt', { numeric: true }));
  const cal = {}; for (const [k, v] of Object.entries(days)) cal[k] = [...v];
  fs.writeFileSync(path.join(OUT, 'lines.json'), JSON.stringify({ ops: OPS, feeds, lines }));
  fs.writeFileSync(path.join(OUT, 'cal.json'), JSON.stringify(cal));
  // só as paragens de que as linhas precisam
  const need = new Set(); for (const f of fs.readdirSync(path.join(OUT, 'l'))) for (const p of JSON.parse(fs.readFileSync(path.join(OUT, 'l', f))).p) p.s.forEach(i => need.add(i));
  const sOut = {}; for (const i of need) if (stops[i]) sOut[i] = stops[i];
  fs.writeFileSync(path.join(OUT, 'stops.json'), JSON.stringify(sOut));
  console.log('linhas', lines.length, 'paragens', need.size);
})().catch(e => { console.error(e); process.exit(1); });
