// Autocarros do Funchal em tempo real — node server.js  (Node 18+, sem dependências)
const http = require('http'), fs = require('fs'), path = require('path');
const BASE = 'https://www.horariosdofunchal.pt/index.php?option=com_ajax&module=transporte&format=json&task=';
const REF = ['51D', '805E']; // paragens de referência (sentido D / sentido S)
const TZ = 'Atlantic/Madeira', PORT = process.env.PORT || 3000;

const cache = new Map(), memo = new Map(), vcache = new Map(), veh = new Map(), trips = new Map();
const once = (k, f) => { if (!memo.has(k)) memo.set(k, f().catch(e => { memo.delete(k); throw e; })); return memo.get(k); };
const pool = async (items, n, fn) => { const out = []; let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; try { out[k] = await fn(items[k]); } catch { out[k] = null; } } }));
  return out; };

async function api(task, params = {}, ttl = 0, edge = ttl) {
  const url = BASE + task + Object.entries(params).map(([k, v]) => '&' + k + '=' + encodeURIComponent(v)).join('');
  const hit = cache.get(url);
  if (hit && Date.now() - hit.t < ttl) return hit.v;
  const r = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0', accept: 'application/json' } });
  if (!r.ok) throw new Error(task + ' HTTP ' + r.status);
  let t = await r.text(); const i = t.indexOf('}{"success"'); if (i > 0) t = t.slice(0, i + 1); // a API devolve 2 JSONs colados
  const v = JSON.parse(t).data; if (ttl) { if (cache.size > 300) cache.clear(); cache.set(url, { t: Date.now(), v }); } return v;
}

const DAY = 6 * 3600e3;
const parts = () => new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).formatToParts(new Date());
const localSec = () => { const p = parts(), g = t => +p.find(x => x.type === t).value; return (g('hour') % 24) * 3600 + g('minute') * 60 + g('second'); };
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date()).replace(/-/g, '');
const sec = s => { const [h, m, x] = s.split(':').map(Number); return h * 3600 + m * 60 + (x || 0); };
const hms = s => [Math.floor(s / 3600) % 24, Math.floor(s % 3600 / 60), Math.round(s) % 60].map(n => String(n).padStart(2, '0')).join(':');
const hav = (a, b, c, d) => { const R = 6371e3, r = Math.PI / 180, x = (c - a) * r, y = (d - b) * r;
  const h = Math.sin(x / 2) ** 2 + Math.cos(a * r) * Math.cos(c * r) * Math.sin(y / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(h)); };

const lines = () => api('getCarreiras', { search: '' }, DAY);
const service = () => api('getServicoAtivo', { date: today() }, DAY);

const lineData = id => once('line:' + id + today(), async () => {
  const sid = await service(), ps = await api('getPercursos', { line: id, service_id: sid }, DAY);
  const patterns = await Promise.all((ps || []).map(async p => {
    const q = { route_id: p.route_id, pattern_id: p.pattern_id };
    const [st, sh] = await Promise.all([api('getParagens', q, DAY), api('getLinhaPercurso', q, DAY)]);
    return { id: p.pattern_id, route: p.route_id, headsign: p.pattern_short_name,
      stops: (st || []).map(s => ({ id: s.stop_id, num: s.num_paragem, name: s.nome_publico.replace(/\s*\([^)]*\)\s*$/, '').replace(/\s+/g, ' '), lat: s.latitude, lon: s.longitude })),
      shape: (sh || []).map(s => [s.shape_pt_lat, s.shape_pt_lon]) };
  }));
  return { id, sid, patterns };
});

const timetable = (route, pat, sid) => once('tt:' + pat + sid, async () => {
  const d = await api('getHorariosPercurso', { route_id: route, pattern_id: pat, time: '00:00:00', service_id: sid }, 0, DAY);
  const m = {}; for (const t of d || []) m[t.trip_id] = t.horarios.map(h => [h.stop_id, sec(h.arrival_time)]); return m;
});

async function vehicles(ids) {
  const key = ids.join(','), hit = vcache.get(key), many = ids.length > 6;
  if (hit && Date.now() - hit.t < (many ? 15000 : 9000)) return hit.v;
  const ld = await Promise.all(ids.map(lineData)), jobs = [];
  for (const l of ld) for (const p of l.patterns) { const s = p.stops; if (!s.length) continue;
    for (const st of many ? [s[s.length - 1]] : [s[s.length - 1], s[s.length >> 1]]) jobs.push({ l, p, st }); }
  const res = await pool(jobs, 8, async j => ({ j, rows: ((await api('getTempoRealParagem', { stop_id: j.st.id })) || {}).data || [] }));
  if (jobs.length && res.every(r => !r)) throw new Error('tempo real indisponível'); // API em baixo: a app usa o horário
  const found = new Map();
  for (const r of res) if (r) for (const x of r.rows) {
    if (!x.has_real_time_data || x.vehicle_lat == null || !x.trip_id.startsWith(r.j.p.id + '_')) continue;
    const k = x.vehicle_number + '|' + x.trip_id, prev = found.get(k);
    if (!prev || x.eta_seconds > prev.x.eta_seconds) found.set(k, { x, j: r.j }); // a paragem mais longe = destino
  }
  // paragem de referência: só para autocarros que ainda lá vão passar
  const refStops = new Map(); for (const l of ld) for (const p of l.patterns) for (const s of p.stops) if (REF.includes(String(s.num).toUpperCase())) refStops.set(s.id, s);
  const refRows = new Map();
  await pool([...refStops.keys()], 4, async id => { for (const x of ((await api('getTempoRealParagem', { stop_id: id }, 4000)) || {}).data || []) if (x.eta_seconds != null) refRows.set(x.vehicle_number + '|' + x.trip_id + '|' + id, x); });
  const now = localSec(), tn = Date.now(), out = [];
  for (const { x, j } of found.values()) {
    const p = j.p, tt = await timetable(p.route, p.id, j.l.sid).catch(() => ({})), sched = tt[x.trip_id] || [];
    const idx = p.stops.findIndex(s => s.id === x.last_visited_stop_code), lat = +x.vehicle_lat, lon = +x.vehicle_lon;
    // velocidade estimada entre duas posições diferentes
    let v = veh.get(x.vehicle_number);
    if (!v) veh.set(x.vehicle_number, v = { lat, lon, t: tn, speed: null });
    else { const d = hav(v.lat, v.lon, lat, lon), dt = (tn - v.t) / 1000;
      if (d >= 8 || dt >= 30) { const s = Math.min(d / dt * 3.6, 110); v.speed = v.speed == null ? s : v.speed * .4 + s * .6; Object.assign(v, { lat, lon, t: tn }); } }
    // saída real: instante em que vimos o autocarro passar a 1ª paragem, recuado pelo tempo programado até lá
    let ts = trips.get(x.trip_id); if (!ts) { if (trips.size > 400) trips.delete(trips.keys().next().value); trips.set(x.trip_id, ts = { pass: {}, last: null }); }
    if (idx >= 0 && ts.last !== idx) { if (ts.last != null && idx > ts.last) ts.pass[idx] = now; ts.last = idx; }
    const dep0 = sched.length ? sched[0][1] : null, obs = Object.keys(ts.pass).map(Number).sort((a, b) => a - b)[0];
    let real = null, kind = null;
    if (obs != null && sched[obs] && dep0 != null) { real = ts.pass[obs] - (sched[obs][1] - dep0); kind = 'observada'; }
    else if (dep0 != null && x.delay_seconds != null) { real = dep0 + x.delay_seconds; kind = 'estimada'; }
    const ls = idx >= 0 ? p.stops[idx] : null;
    const rs = p.stops.find((s, i) => i > idx && REF.includes(String(s.num).toUpperCase())), rr = rs && refRows.get(x.vehicle_number + '|' + x.trip_id + '|' + rs.id);
    const ref = rr ? { num: rs.num, name: rs.name, eta: rr.eta_seconds, sched: rr.scheduled_time, display: rr.display_time } : null;
    out.push({ vehicle: x.vehicle_number, line: x.numero_novo, short: x.line_id, color: '#' + x.route_color, headsign: x.headsign, dir: x.direction_id,
      lat, lon, speed: v.speed == null ? null : Math.round(v.speed), delay: x.delay_seconds, ref, last: ls && { num: ls.num, name: ls.name }, idx, total: p.stops.length,
      depSched: dep0 == null ? null : hms(dep0), depReal: real == null ? null : hms(real), depKind: kind });
  }
  const v = { at: hms(now), vehicles: out.sort((a, b) => a.short.localeCompare(b.short, 'pt', { numeric: true }) || a.vehicle - b.vehicle) };
  vcache.set(key, { t: Date.now(), v }); return v;
}

const stopInfo = async id => (((await api('getTempoRealParagem', { stop_id: id }, 5000)) || {}).data || []).map(x => ({
  line: x.numero_novo, short: x.line_id, color: '#' + x.route_color, headsign: x.headsign, sched: x.scheduled_time, display: x.display_time,
  live: !!x.has_real_time_data, eta: x.eta_seconds ?? null, delay: x.delay_seconds ?? null, vehicle: x.vehicle_number, atStop: !!x.at_stop }));

// ---- horários completos (por paragem) e avisos
const HDR = { 'user-agent': 'Mozilla/5.0', referer: 'https://www.horariosdofunchal.pt/', accept: 'text/html' };
const ALERTS = 'https://www.horariosdofunchal.pt/index.php/alertas?option=com_alertastransporte&Itemid=270&ordenacao=recente&carreira=';
const dec = s => s.replace(/&nbsp;/g, ' ').replace(/&ordm;/g, 'º').replace(/&ordf;/g, 'ª').replace(/&ndash;/g, '–').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n)).replace(/&amp;/g, '&');
const txt = h => dec(h.replace(/<(script|style)[\s\S]*?<\/\1>/gi, '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
const DT = '(\\d{2})\\/(\\d{2})\\/(\\d{4})(?:\\s+(\\d{2}):(\\d{2}))?';
const key = (s, end) => { const m = s && s.match(new RegExp(DT)); return m ? +(m[3] + m[2] + m[1] + (m[4] ? m[4] + m[5] : end ? '2359' : '0000')) : null; };

let alertsC = null;
async function alerts() {
  if (alertsC && Date.now() - alertsC.t < 300000) return alertsC.v;
  const r = await fetch(ALERTS, { headers: HDR });
  if (!r.ok) throw new Error('alertas HTTP ' + r.status);
  const html = await r.text(), items = [], seen = new Set(), re = /<h3[^>]*>([\s\S]*?)<\/h3>([\s\S]*?)(?=<h[1-4][\s>]|$)/gi;
  const p = localSec(), now = +today() * 10000 + Math.floor(p / 3600) * 100 + Math.floor(p % 3600 / 60);
  let m;
  while ((m = re.exec(html))) {
    const id = (m[2].match(/view=alerta(?:&amp;|&)id=(\d+)/) || [])[1];
    if (!id || seen.has(id)) continue; seen.add(id);
    const t = txt(m[2]);
    const pub = (t.match(new RegExp(DT + '(?=\\s|$)')) || [])[0] || null;
    const ini = (t.match(new RegExp('in[ií]cio:?\\s*(' + DT + ')', 'i')) || [])[1] || null;
    const fim = (t.match(new RegExp('conclus[aã]o:?\\s*(' + DT + '|N\\.?D\\.?)', 'i')) || [])[1] || null;
    const rest = t.replace(new RegExp(DT, 'g'), ' ').replace(/\d{2}:\d{2}/g, ' ');
    const lines = [...new Set(rest.match(/\b\d{3}\b/g) || [])];
    const a = key(ini), b = key(fim, true);
    const status = a != null && a > now ? 'agendado' : b != null && b < now ? 'terminado' : 'ativo';
    items.push({ id, title: txt(m[1]), published: pub, start: ini, end: fim && /\d/.test(fim) ? fim : null, status, lines, url: 'https://www.horariosdofunchal.pt/index.php/alertas?view=alerta&id=' + id });
  }
  const v = { at: hms(p), items }; alertsC = { t: Date.now(), v }; return v;
}

// horários de hoje: minutos de passagem por paragem, para cada percurso
const tableData = id => once('table:' + id + today(), async () => {
  const l = await lineData(id), patterns = [];
  for (const p of l.patterns) {
    const tt = await timetable(p.route, p.id, l.sid), times = {};
    for (const trip of Object.values(tt)) for (const [sid, s] of trip) (times[sid] ||= []).push(Math.round(s / 60));
    for (const k in times) times[k] = [...new Set(times[k])].sort((a, b) => a - b);
    patterns.push({ id: p.id, headsign: p.headsign, stops: p.stops, times });
  }
  return { id, sid: l.sid, patterns };
});

const loadData = async n => JSON.parse(await fs.promises.readFile(path.join(__dirname, 'data', n), 'utf8'));
// ---- horários programados (GTFS do Horários do Funchal + SIGA), gerados por tools/build-gtfs.js em data/
const sj = new Map();
const sget = n => { if (!sj.has(n)) sj.set(n, loadData(n).catch(e => { sj.delete(n); throw e; })); return sj.get(n); };
const nrm = s => String(parseInt(s, 10));
const sLines = async () => (await sget('lines.json')).lines;
const activeSet = async d => new Set((await sget('cal.json'))[d] || []);
const prevDay = d => new Date(Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8) - 1)).toISOString().slice(0, 10).replace(/-/g, '');
const hhmm = s => hms(s).slice(0, 5);
const sResolve = async id => { if (id.includes(':')) return id; const f = (await sLines()).find(l => l.op === 'hf' && nrm(l.num) === nrm(id)); return f && f.id; }; // id da API do HF -> linha do GTFS
const sRaw = key => once('sr:' + key, async () => { // percursos com forma descodificada e distâncias acumuladas
  const d = await sget('l/' + key.replace(':', '-') + '.json');
  for (const p of d.p) { let a = 0, o = 0; p.g = []; for (let i = 0; i < p.sh.length; i += 2) { a += p.sh[i]; o += p.sh[i + 1]; p.g.push([a / 1e5, o / 1e5]); }
    p.c = [0]; for (let i = 1; i < p.g.length; i++) p.c.push(p.c[i - 1] + hav(p.g[i - 1][0], p.g[i - 1][1], p.g[i][0], p.g[i][1])); }
  return d; });
const sLine = key => once('sl:' + key, async () => { const [d, st] = await Promise.all([sRaw(key), sget('stops.json')]);
  return { id: key, sid: 'gtfs', sched: true, patterns: d.p.map((p, i) => ({ id: key + '#' + i, route: key, headsign: p.h,
    stops: p.s.map(id => { const s = st[id] || [id, id, 0, 0]; return { id, num: s[0], name: s[1], lat: s[2], lon: s[3] }; }), shape: p.g })) }; });

function posAt(p, st, i, f) { // entre a paragem i e i+1, seguindo a forma do percurso
  const a = p.si[i], b = p.si[i + 1];
  if (!p.g.length || b - a < 1) { const A = st[p.s[i]], B = st[p.s[i + 1]]; return [A[2] + (B[2] - A[2]) * f, A[3] + (B[3] - A[3]) * f]; }
  const tg = p.c[a] + (p.c[b] - p.c[a]) * f; let k = a; while (k < b - 1 && p.c[k + 1] < tg) k++;
  const u = Math.max(0, Math.min(1, (tg - p.c[k]) / ((p.c[k + 1] - p.c[k]) || 1)));
  return [p.g[k][0] + (p.g[k + 1][0] - p.g[k][0]) * u, p.g[k][1] + (p.g[k + 1][1] - p.g[k][1]) * u]; }

const sDays = async () => { const t = today(), y = prevDay(t); const [A, B] = await Promise.all([activeSet(t), activeSet(y)]); return [[A, 0], [B, 86400]]; };

// autocarros "a circular agora" segundo o horário (sem GPS): posição estimada ao longo do percurso
async function sVehicles(keys) {
  const days = await sDays(), now = localSec(), st = await sget('stops.json'), all = await sLines(), out = [];
  for (const key of keys) { const info = all.find(l => l.id === key); let d; try { d = await sRaw(key); } catch { continue; } if (!info) continue;
    d.p.forEach((p, pi) => { for (const [si, start, ti] of p.t) for (const [set, off] of days) {
      if (!set.has(d.sv[si])) continue; const t = now + off, o = p.tm[ti]; if (t < start || t > start + o[o.length - 1]) continue;
      let i = 0; while (i < o.length - 2 && start + o[i + 1] <= t) i++;
      const t0 = start + o[i], t1 = start + o[i + 1], f = t1 > t0 ? (t - t0) / (t1 - t0) : 0, [lat, lon] = posAt(p, st, i, f), ls = st[p.s[i]], ns = st[p.s[i + 1]];
      out.push({ vehicle: pi + '-' + start, line: info.num, short: info.short, color: info.color, op: info.op, headsign: p.h, dir: p.d, lat, lon, speed: null, delay: null, ref: null,
        last: { num: ls[0], name: ls[1] }, next: { num: ns[0], name: ns[1], eta: Math.max(0, Math.round(t1 - t)) }, idx: i, total: p.s.length,
        depSched: hms(start), depReal: null, depKind: null, sched: true }); } }); }
  return out; }

// próximas passagens numa paragem, só para as linhas indicadas
async function sStop(id, keys) {
  const days = await sDays(), now = localSec(), all = await sLines(), out = [];
  for (const key of keys) { const info = all.find(l => l.id === key); let d; try { d = await sRaw(key); } catch { continue; } if (!info) continue;
    for (const p of d.p) { const k = p.s.indexOf(id); if (k < 0 || k === p.s.length - 1) continue;
      for (const [si, start, ti] of p.t) for (const [set, off] of days) { if (!set.has(d.sv[si])) continue; const t = start + p.tm[ti][k], diff = t - off - now; if (diff < -60 || diff > 4 * 3600) continue;
        out.push({ line: info.num, short: info.short, color: info.color, headsign: p.h, sched: hhmm(t), display: diff < 60 ? 'agora' : diff < 3600 ? Math.round(diff / 60) + ' min' : hhmm(t), live: false, stat: true, eta: Math.max(0, diff), delay: null, vehicle: null, atStop: false }); } } }
  return out.sort((a, b) => a.eta - b.eta).slice(0, 12); }

// horário de hoje: partidas da 1.ª paragem de cada percurso (minutos desde as 00:00)
async function sTimetable(key) {
  const [A] = (await sDays())[0], st = await sget('stops.json'), d = await sRaw(key), info = (await sLines()).find(l => l.id === key), m = new Map();
  for (const p of d.p) { const times = [...new Set(p.t.filter(x => A.has(d.sv[x[0]])).map(x => Math.round(x[1] / 60)))]; if (!times.length) continue;
    const from = st[p.s[0]] ? st[p.s[0]][1] : '', to = st[p.s[p.s.length - 1]] ? st[p.s[p.s.length - 1]][1] : '', k = from + '|' + p.h + '|' + to, cur = m.get(k);
    if (cur) cur.times = [...new Set([...cur.times, ...times])]; else m.set(k, { headsign: p.h, from, to, times }); }
  const patterns = [...m.values()].map(x => ({ ...x, times: x.times.sort((a, b) => a - b) })).sort((a, b) => b.times.length - a.times.length);
  return { id: key, date: today(), name: info && info.name, patterns }; }

// lista de linhas: HF ao vivo (API) + CAM e Rodoeste do GTFS; se a API do HF falhar, as linhas do HF vêm também do GTFS
async function allLines() {
  const S = await sLines().catch(() => []); let live = null;
  try { live = (await lines()).map(x => ({ id: x.line_short_name, num: x.numero_novo, name: x.nome, color: '#' + x.route_color, pdf: x.route_url, op: 'hf', short: x.line_short_name })); } catch (e) { if (!S.length) throw e; }
  const stat = S.filter(l => !live || l.op !== 'hf').map(l => ({ id: l.id, num: l.num, name: l.name, color: l.color, pdf: l.pdf, op: l.op, short: l.short, sched: true, fb: !live }));
  return live ? [...live, ...stat] : stat; }

async function allVehicles(ids) {
  const live = ids.filter(i => !i.includes(':')), stat = ids.filter(i => i.includes(':')), out = { at: hms(localSec()), vehicles: [], fallback: false };
  if (live.length) { try { const r = await vehicles(live); out.at = r.at; out.vehicles.push(...r.vehicles); }
    catch (e) { const ks = (await Promise.all(live.map(sResolve).map(p => p.catch(() => null)))).filter(Boolean); if (!ks.length) throw e; stat.push(...ks); out.fallback = true; } }
  if (stat.length) out.vehicles.push(...await sVehicles([...new Set(stat)]));
  out.vehicles.sort((a, b) => a.short.localeCompare(b.short, 'pt', { numeric: true }) || String(a.vehicle).localeCompare(String(b.vehicle), 'pt', { numeric: true }));
  return out; }

async function anyLine(id) {
  if (id.includes(':')) return sLine(id);
  try { return await lineData(id); } catch (e) { const k = await sResolve(id).catch(() => null); if (!k) throw e; return sLine(k); } }

const tiles = new Map(); // cache de tiles do mapa (OpenMapTiles do horariosdofunchal.pt)
async function tile(z, x, y) {
  const k = z + '/' + x + '/' + y, hit = tiles.get(k);
  if (hit) return hit;
  const r = await fetch('https://www.horariosdofunchal.pt/tiles/styles/basic-preview/512/' + k + '.png',
    { headers: { 'user-agent': 'Mozilla/5.0', referer: 'https://www.horariosdofunchal.pt/' } });
  if (!r.ok) throw new Error('tile HTTP ' + r.status);
  const b = Buffer.from(await r.arrayBuffer());
  if (tiles.size > 3000) tiles.delete(tiles.keys().next().value);
  tiles.set(k, b); return b;
}

http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x'), q = Object.fromEntries(u.searchParams);
  const send = (c, b, t = 'application/json') => { res.writeHead(c, { 'content-type': t + '; charset=utf-8', 'cache-control': 'no-store', 'access-control-allow-origin': '*' }); res.end(typeof b === 'string' ? b : JSON.stringify(b)); };
  try {
    const m = u.pathname.match(/^\/tiles\/(\d+)\/(\d+)\/(\d+)\.png$/);
    if (m) { const b = await tile(m[1], m[2], m[3]); res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400' }); return res.end(b); }
    if (u.pathname === '/api/lines') return send(200, await allLines());
    if (u.pathname === '/api/line') return send(200, await anyLine(q.line));
    if (u.pathname === '/api/vehicles') return send(200, await allVehicles((q.lines || '').split(',').filter(Boolean)));
    if (u.pathname === '/api/stop') return send(200, q.lines ? await sStop(q.id, (await Promise.all(q.lines.split(',').map(sResolve))).filter(Boolean)) : await stopInfo(q.id));
    if (u.pathname === '/api/timetable') { const k = await sResolve(q.line); return k ? send(200, await sTimetable(k)) : send(404, { error: 'linha sem horário' }); }
    if (u.pathname === '/api/table') return send(200, await tableData(q.line));
    if (u.pathname === '/api/alerts') return send(200, await alerts());
    const files = { '/': ['index.html', 'text/html'], '/index.html': ['index.html', 'text/html'], '/style.css': ['style.css', 'text/css'], '/app.js': ['app.js', 'text/javascript'] };
    const f = files[u.pathname]; if (!f) return send(404, { error: 'not found' });
    send(200, fs.readFileSync(path.join(__dirname, f[0]), 'utf8'), f[1]);
  } catch (e) { send(502, { error: String(e.message || e) }); }
}).listen(PORT, () => console.log('Abre http://localhost:' + PORT));
