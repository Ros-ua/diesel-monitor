// Збір локацій зарядних станцій електромобілів по Україні з OpenStreetMap
// (Overpass API, без ключів). Пише public/data/ev-stations.json.
// Локації змінюються повільно — запускати раз на тиждень.
// Запуск: node scripts/ev-collect.mjs

import { readFile, writeFile, rename, rm, mkdtemp, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DATA_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'data');
const ENDPOINT = 'https://overpass.private.coffee/api/interpreter';

// Канонічні мережі + їх варіанти написання в OSM (для нормалізації operator/brand)
const NETWORKS = [
  ['Toka', /toka|autoenterprise|auto\s*enterprise|автоентерпрайз/i],
  ['Ionity', /ionity/i],
  ['YASNO', /yasno|ясно/i],
  ['GoToU', /go.?to.?u/i],
  ['Ecofactor', /ecofactor|еко.?фактор/i],
  ['EVA', /\beva\b|eva.?charg/i],
  ['Faster', /faster/i],
  ['WOG', /\bwog\b|вог/i],
  ['OKKO', /okko|окко/i],
  ['UGV', /\bugv\b/i],
  ['Порше', /porsche|порше/i],
  ['Tesla', /tesla|тесла/i],
];

function canonicalNetwork(tags) {
  const raw = [tags.operator, tags.brand, tags.network, tags.name].filter(Boolean).join(' ');
  for (const [name, re] of NETWORKS) if (re.test(raw)) return name;
  return null; // невідома мережа
}

function powerKw(tags) {
  // збираємо максимальну потужність із різних тегів OSM
  const cands = [];
  for (const [k, v] of Object.entries(tags)) {
    if (/output|maxpower|charge$|:kw$/i.test(k) || k === 'maxpower') {
      const m = String(v).match(/(\d+(?:[.,]\d+)?)\s*k?w?/i);
      if (m) cands.push(parseFloat(m[1].replace(',', '.')));
    }
  }
  const pw = Math.max(0, ...cands);
  return pw > 0 && pw < 1000 ? Math.round(pw) : null;
}

// Тимчасово окуповані території — не показуємо (станції недоступні/недостовірні).
// Прямокутники приблизні по областях; невелика похибка на межах припустима.
const EXCLUDE = [
  { name: 'Крим', latMin: 44.0, latMax: 46.25, lonMin: 32.4, lonMax: 36.65 },
  { name: 'Донеччина', latMin: 46.85, latMax: 49.1, lonMin: 36.55, lonMax: 38.95 },
  { name: 'Луганщина', latMin: 48.0, latMax: 49.95, lonMin: 38.1, lonMax: 40.25 },
  // окуповане Приазовʼя (Бердянськ, Мелітополь, Енергодар) — без вільних Запоріжжя/Херсона
  { name: 'Приазовʼя', latMin: 46.3, latMax: 47.6, lonMin: 34.5, lonMax: 37.2 },
];
const isOccupied = (lat, lon) =>
  EXCLUDE.some(z => lat >= z.latMin && lat <= z.latMax && lon >= z.lonMin && lon <= z.lonMax);

function sockets(tags) {
  const out = [];
  if (tags['socket:type2'] || tags['socket:type2_combo']) out.push('Type2');
  if (tags['socket:ccs'] || tags['socket:type2_combo']) out.push('CCS');
  if (tags['socket:chademo']) out.push('CHAdeMO');
  if (tags['socket:type1']) out.push('Type1');
  return out;
}

export async function overpass(query, validate, { fetchFn = fetch, sleep = ms => new Promise(r => setTimeout(r, ms)), timeoutMs = 150_000 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetchFn(ENDPOINT, {
        signal: AbortSignal.timeout(timeoutMs),
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'diesel-monitor-ev (https://github.com/Ros-ua/diesel-monitor)' },
        body: 'data=' + encodeURIComponent(query),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      return validate(data);
    } catch (e) {
      lastErr = e;
      console.log(`overpass ${ENDPOINT} (спроба ${attempt + 1}): ${e.message}`);
    }
    if (attempt < 2) await sleep(8000 * (attempt + 1));
  }
  throw lastErr;
}

export const QUERY =
  '[out:json][timeout:120];area["ISO3166-1"="UA"]["admin_level"="2"]->.ua;' +
  'node["amenity"="charging_station"](area.ua)->.stations;.stations out body;.stations out count;';

// HTTP 200 does not guarantee a complete or fresh Overpass result.
export function parseStations(data, previousCount, now = Date.now()) {
  if (!data || data.remark || !Array.isArray(data.elements)) throw new Error('incomplete Overpass response');
  const baseTime = Date.parse(data.osm3s?.timestamp_osm_base);
  if (!Number.isFinite(baseTime) || now - baseTime > 3 * 86400_000 || baseTime > now + 300_000) throw new Error('stale/invalid OSM timestamp');
  const areasTime = data.osm3s?.timestamp_areas_base;
  if (areasTime && (!Number.isFinite(Date.parse(areasTime)) || now - Date.parse(areasTime) > 7 * 86400_000 || Date.parse(areasTime) > now + 300_000)) throw new Error('stale/invalid area timestamp');
  const count = data.elements.at(-1);
  const elements = data.elements.slice(0, -1);
  if (count?.type !== 'count' || !/^\d+$/.test(String(count.tags?.nodes)) || Number(count.tags.nodes) !== elements.length) throw new Error('missing/mismatched final count');
  const ids = new Set();

  // дефолтні беззмістовні назви OSM → null
  const DEF = /^(ev )?charging station|^зарядна станц|^charging|^station|^зарядка$/i;
  const stations = [];
  for (const el of elements) {
    if (el.type !== 'node' || !Number.isSafeInteger(el.id) || ids.has(el.id) || el.tags?.amenity !== 'charging_station' || !Number.isFinite(el.lat) || !Number.isFinite(el.lon)) throw new Error('invalid/duplicate station');
    ids.add(el.id);
    const t = el.tags ?? {};
    const lat = el.lat ?? el.center?.lat;
    const lon = el.lon ?? el.center?.lon;
    if (lat == null || lon == null) continue;
    if (isOccupied(lat, lon)) continue; // тимчасово окуповані території
    const nm = t.name || t.operator || t.brand || null;
    stations.push({
      lat: Math.round(lat * 1e5) / 1e5,
      lon: Math.round(lon * 1e5) / 1e5,
      net: canonicalNetwork(t),
      name: nm && !DEF.test(nm) ? nm : null,
      pw: powerKw(t),
      sk: sockets(t),
    });
  }

  if (!Number.isSafeInteger(previousCount) || previousCount <= 0 || !stations.length || stations.length < previousCount * 0.75) throw new Error('station count unsafe: ' + stations.length + '/' + previousCount);
  return stations;
}

export async function main({ dataFile = path.join(DATA_DIR, 'ev-stations.json'), now, ...transport } = {}) {
  const previous = JSON.parse(await readFile(dataFile, 'utf8'));
  if (!Array.isArray(previous.stations) || previous.count !== previous.stations.length || previous.count <= 0) throw new Error('invalid previous snapshot');
  const stations = await overpass(QUERY, data => parseStations(data, previous.count, now ?? Date.now()), transport);
  const byNet = {};
  for (const s of stations) byNet[s.net || '—'] = (byNet[s.net || '—'] || 0) + 1;

  const tempDir = await mkdtemp(dataFile + '.tmp-');
  const tempFile = path.join(tempDir, 'snapshot.json');
  try {
    await writeFile(tempFile, JSON.stringify({ updated: new Date(now ?? Date.now()).toISOString(), count: stations.length, stations }), { flag: 'wx' });
    await rename(tempFile, dataFile);
  } finally {
    await rm(tempFile, { force: true });
    await rmdir(tempDir);
  }
  console.log(`ev-stations.json: ${stations.length} станцій`);
  console.log('за мережами:', Object.entries(byNet).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}:${v}`).join(', '));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(e => {
  console.error('ev-collect ЗБІЙ:', e.message);
  process.exit(1);
});
