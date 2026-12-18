// Making a segment follow OSM ways, with either of two routers, chosen per route:
//
//  osrm   FOSSGIS's public OSRM server (routing.openstreetmap.de), the one behind
//         openstreetmap.org's own directions. No key. Its policy: non-commercial use, at most
//         one request a second, attribution and a "fix the map" link. Requests go through
//         MapTracer's proxy where it can be reached (upstream.js).
//  local  Routing done in this page: the OSM ways around a segment are downloaded from Overpass
//         and searched with A*. No routing server at all, but only practical for short segments.
//
// Both return { path, seconds }: the path between the points where the segment's ends meet the
// network (the caller joins those to the waypoints), and for driving the router's travel time.
// Walking and cycling times come from pace.js instead, which accounts for hills.

import { clamp, haversine } from './geo.js';
import { BusyError, CancelledError, upstream } from './upstream.js';

export const ENGINES = {
  osrm: { label: 'OSRM', credit: 'Routing © OSRM, FOSSGIS' },
  local: { label: 'In-browser', credit: 'Paths routed in-browser from Overpass data' },
};
export const DEFAULT_ENGINE = 'osrm';

export class RoutingError extends Error {}

const RAD = Math.PI / 180;

/* ---------- OSRM ---------- */

const OSRM_PROFILE = { walk: 'foot', run: 'foot', bike: 'bike', car: 'car' };
const OSRM_MAX_POINTS = 25;

/** Google's encoded polyline at the given precision (OSRM's polyline6 is 1e6). */
export function decodePolyline(str, precision = 1e6) {
  const out = [];
  let i = 0;
  let lat = 0;
  let lng = 0;
  const next = () => {
    let result = 0;
    let shift = 0;
    let b;
    do {
      b = str.charCodeAt(i++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    return result & 1 ? ~(result >> 1) : result >> 1;
  };
  while (i < str.length) {
    lat += next();
    lng += next();
    out.push({ lat: lat / precision, lng: lng / precision });
  }
  return out;
}

function pushUnique(list, p) {
  const last = list[list.length - 1];
  if (!last || last.lat !== p.lat || last.lng !== p.lng) list.push(p);
}

async function osrmRequest(points, mode, isWanted) {
  const coords = points.map((p) => `${p.lng.toFixed(6)},${p.lat.toFixed(6)}`).join(';');
  const path = `/routed-${OSRM_PROFILE[mode] || 'foot'}/route/v1/driving/${coords}?overview=false&steps=true&geometries=polyline6`;
  let res;
  try {
    res = await upstream('osrm', path, { isWanted });
  } catch (err) {
    if (err instanceof CancelledError) throw err;
    if (err instanceof BusyError) throw new RoutingError('The routing server is busy. Try again in a moment.');
    throw new RoutingError('The OSRM server couldn’t be reached.');
  }
  if (res.status === 429) throw new RoutingError('The OSRM server is busy. Try again in a moment.');
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* not JSON: handled below */
  }
  if (!data) throw new RoutingError(`The OSRM server answered with an error (${res.status}).`);
  if (data.code !== 'Ok') {
    if (data.code === 'NoRoute') throw new RoutingError('OSRM found no way to get between these waypoints.');
    if (data.code === 'NoSegment') throw new RoutingError('A waypoint is too far from any path OSRM knows about.');
    throw new RoutingError(data.message || `OSRM couldn’t route this (${data.code}).`);
  }
  return data.routes[0].legs.map((leg) => {
    const path = [];
    const names = { streets: {}, cities: {} }; // OSRM gives street names, not cities
    for (const step of leg.steps) {
      for (const p of decodePolyline(step.geometry)) pushUnique(path, p);
      addLength(names.streets, step.name || step.ref, step.distance);
    }
    return { path, seconds: mode === 'car' ? leg.duration : null, names };
  });
}

// Meters along a route by name, for naming routes after the street, trail or city they're on.
function addLength(byName, name, meters) {
  name = (name || '').trim();
  if (name && meters > 0) byName[name] = (byName[name] || 0) + meters;
}

// The city a way says it's in, if it says: addr:city, is_in:city, or the first part of is_in.
const cityOf = (tags) => tags['addr:city'] || tags['is_in:city'] || (tags.is_in || '').split(/[,;]/)[0];

/**
 * Routes consecutive waypoints with OSRM: one request for up to 25 waypoints, split back into
 * one path per segment. Returns [{ path, seconds, names } | { error }] for each segment, where names
 * is { streets, cities }: meters along the segment by street (or trail) name, and by city.
 * Throws CancelledError if `isWanted()` is false when a request's turn comes.
 */
export async function routeOsrm(points, mode, isWanted = () => true) {
  const results = [];
  for (let start = 0; start < points.length - 1; start += OSRM_MAX_POINTS - 1) {
    const chunk = points.slice(start, start + OSRM_MAX_POINTS);
    try {
      results.push(...(await osrmRequest(chunk, mode, isWanted)));
    } catch (err) {
      if (err instanceof CancelledError) throw err;
      if (chunk.length === 2 || !(err instanceof RoutingError)) {
        for (let i = 1; i < chunk.length; i++) results.push({ error: err.message });
        continue;
      }
      // One bad segment fails the whole request: route them one by one to find it.
      for (let i = 1; i < chunk.length; i++) {
        try {
          results.push((await osrmRequest([chunk[i - 1], chunk[i]], mode, isWanted))[0]);
        } catch (e) {
          if (e instanceof CancelledError) throw e;
          results.push({ error: e.message });
        }
      }
    }
  }
  return results;
}

/* ---------- in-browser routing on Overpass data ---------- */

const TILE_Z = 14; // about 2.4 km across at the equator
const MAX_TILES = 25;
const CACHE_NAME = 'maptracer-osm-v1';
const CACHE_TTL = 7 * 24 * 3600 * 1000;
const CACHE_MAX = 300;
const tileMemo = new Map(); // "x/y" -> Promise<way[]>

// The Overpass servers, tried in order (the same list MultiModalNav uses). Public Overpass
// servers are often overloaded, so each one that fails is skipped for a while, and keyed
// servers join in when you paste their key into Settings.
const DRESEL_REGIONS = [
  ['api-na', [24, -170, 72, -52]], // inside the US and Canada extract
  ['api', [36, -11, 71, 30]], // inside the Europe extract
];
const keys = { nextgis: '', fairwaymapper: '' };

/** A keyed server's URL: the key goes into `template`, or the value is already the full URL. */
function keyed(template, value) {
  const v = (value || '').trim();
  if (!v) return null;
  if (v.startsWith('https://')) return v;
  return /^[\w-]+$/.test(v) ? template(v) : null;
}

export const OVERPASS_SERVERS = [
  {
    id: 'private.coffee',
    name: 'Private.coffee',
    url: () => 'https://overpass.private.coffee/api/interpreter',
  },
  {
    id: 'dresel',
    name: 'dresel.systems',
    url: ([s, w, n, e]) => {
      const region = DRESEL_REGIONS.find(([, [bs, bw, bn, be]]) => s >= bs && n <= bn && w >= bw && e <= be);
      return region ? `https://ovp.dresel.systems/${region[0]}/interpreter` : null;
    },
  },
  {
    id: 'nextgis',
    name: 'NextGIS',
    url: () => keyed((k) => `https://overpass.nextgis.com/${k}/api/interpreter`, keys.nextgis),
  },
  {
    id: 'fairwaymapper',
    name: 'FairwayMapper',
    url: () => keyed((k) => `https://api.fairwaymapper.com/k/${k}/api/interpreter`, keys.fairwaymapper),
    quota: { per: 'month', limit: 1800 }, // its free tier is 2,000 a month
  },
  {
    id: 'overpass-api.de',
    name: 'overpass-api.de',
    url: () => 'https://overpass-api.de/api/interpreter',
    quota: { per: 'day', limit: 50 }, // it asks apps to keep regular use under 100 a day
  },
];

/** Keys for the servers that need one. They stay in this browser and go only to their server. */
export function setOverpassKeys(next) {
  for (const k of Object.keys(keys)) keys[k] = (next?.[k] || '').trim();
}

export function keyLooksValid(value) {
  const v = (value || '').trim();
  return !v || v.startsWith('https://') || /^[\w-]+$/.test(v);
}

// Per-server pause after a failure: 5 minutes, doubling each time, up to an hour.
const health = new Map();
const failed = (id) => {
  const failures = (health.get(id)?.failures || 0) + 1;
  health.set(id, { failures, until: Date.now() + Math.min(300 * 2 ** (failures - 1), 3600) * 1000 });
};

// Queries sent to a capped server this day or month, counted in this browser.
function quotaKey(server) {
  const iso = new Date().toISOString();
  return `maptracer.quota.${server.id}.${server.quota.per === 'day' ? iso.slice(0, 10) : iso.slice(0, 7)}`;
}
function quotaUsed(server) {
  try {
    return Number(localStorage.getItem(quotaKey(server))) || 0;
  } catch {
    return 0;
  }
}
/** How much of a capped server's allowance this browser has used: { used, limit, per }. */
export function quotaStatus(id) {
  const server = OVERPASS_SERVERS.find((s) => s.id === id);
  return { used: quotaUsed(server), limit: server.quota.limit, per: server.quota.per };
}

function spendQuota(server) {
  try {
    localStorage.setItem(quotaKey(server), String(quotaUsed(server) + 1));
  } catch {
    /* storage unavailable */
  }
}

// One query at a time per server.
const queues = new Map();
function inTurn(id, fn) {
  const run = (queues.get(id) || Promise.resolve()).then(fn);
  queues.set(id, run.catch(() => {}));
  return run;
}

// POST, as Private.coffee asks; a form body keeps it a simple request, with no CORS preflight.
async function ask(url, query, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method: 'POST', body: new URLSearchParams({ data: query }), signal: ctrl.signal });
    if (res.status === 401 || res.status === 403 || res.status === 404) return { error: 'key rejected', status: res.status };
    if (!res.ok) return { error: `HTTP ${res.status}` };
    const text = await res.text();
    // Overpass reports some failures (timeouts, database trouble) as an HTML page or a JSON
    // "remark" with status 200, so an answer only counts once it parses cleanly.
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return { error: 'server error page' };
    }
    if (/error/i.test(data.remark || '')) return { error: data.remark };
    return { text };
  } catch (err) {
    return { error: err.name === 'AbortError' ? 'timed out' : 'unreachable from the browser' };
  } finally {
    clearTimeout(timer);
  }
}

async function overpass(query, bbox) {
  const tried = [];
  for (const server of OVERPASS_SERVERS) {
    const url = server.url(bbox);
    if (!url || (health.get(server.id)?.until || 0) > Date.now()) continue;
    if (server.quota && quotaUsed(server) >= server.quota.limit) continue;
    if (server.quota) spendQuota(server);
    const result = await inTurn(server.id, () => ask(url, query, 25000));
    if (result.text) {
      health.delete(server.id);
      return result.text;
    }
    failed(server.id);
    tried.push(`${server.name}: ${result.error}`);
  }
  const hasKeys = keys.nextgis || keys.fairwaymapper;
  throw new RoutingError(
    `Couldn’t download map data: ${tried.length ? tried.join('; ') : 'every Overpass server is paused after recent failures'}. ` +
      `${hasKeys ? '' : 'Adding a NextGIS or FairwayMapper key in Settings gives it more servers to try. '}Or switch this route to OSRM.`,
  );
}

/** Checks one server with a tiny query. Resolves to { ok } or { error }. */
export async function testOverpassServer(id) {
  const server = OVERPASS_SERVERS.find((s) => s.id === id);
  const url = server?.url([40, -100, 40, -100]);
  if (!url) return { error: 'No valid key entered.' };
  const result = await ask(url, '[out:json][timeout:10];node(1);out ids;', 20000);
  if (result.text) return { ok: true };
  if (result.error === 'unreachable from the browser') {
    return { error: 'Couldn’t reach it from this page. The server may not allow requests from web pages, or you may be offline.' };
  }
  return { error: result.error === 'key rejected' ? 'The server rejected this key.' : `The server answered: ${result.error}.` };
}

function tileBounds(x, y) {
  const n = 2 ** TILE_Z;
  const lat = (t) => Math.atan(Math.sinh(Math.PI * (1 - (2 * t) / n))) / RAD;
  return { s: lat(y + 1), w: (x / n) * 360 - 180, n: lat(y), e: ((x + 1) / n) * 360 - 180 };
}

function tileOf(lat, lng) {
  const n = 2 ** TILE_Z;
  const s = Math.sin(clamp(lat, -85, 85) * RAD);
  return {
    x: Math.floor(((lng + 180) / 360) * n),
    y: Math.floor((0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n),
  };
}

async function openCache() {
  try {
    return typeof caches === 'undefined' ? null : await caches.open(CACHE_NAME);
  } catch {
    return null;
  }
}

function parseWays(text) {
  const ways = [];
  for (const el of JSON.parse(text).elements || []) {
    if (el.type !== 'way' || !el.nodes || !el.geometry || el.geometry.some((g) => !g)) continue;
    ways.push({ id: el.id, nodes: el.nodes, geometry: el.geometry, tags: el.tags || {} });
  }
  return ways;
}

// Every highway in a tile, kept for a week in Cache Storage so routing nearby again, or after a
// reload, doesn't download it again.
function loadTile(x, y) {
  const key = `${x}/${y}`;
  let p = tileMemo.get(key);
  if (p) return p;
  p = (async () => {
    const cacheKey = `https://maptracer.invalid/osm/${TILE_Z}/${key}`;
    const cache = await openCache();
    const hit = await cache?.match(cacheKey);
    if (hit && Date.now() - Number(hit.headers.get('x-saved')) < CACHE_TTL) return parseWays(await hit.text());
    const b = tileBounds(x, y);
    const bbox = [b.s, b.w, b.n, b.e].map((v) => v.toFixed(6)).join(',');
    const text = await overpass(
      `[out:json][timeout:25];way["highway"]["highway"!~"^(proposed|construction|abandoned|disused|razed|platform|raceway|bus_stop|elevator|rest_area|services|emergency_bay)$"]["area"!="yes"](${bbox});out body geom;`,
      [b.s, b.w, b.n, b.e],
    );
    if (cache) {
      try {
        await cache.put(cacheKey, new Response(text, { headers: { 'content-type': 'application/json', 'x-saved': String(Date.now()) } }));
        const keys = await cache.keys();
        for (const old of keys.slice(0, Math.max(0, keys.length - CACHE_MAX))) await cache.delete(old);
      } catch {
        /* quota: just don't cache */
      }
    }
    return parseWays(text);
  })();
  p.catch(() => tileMemo.delete(key));
  tileMemo.set(key, p);
  if (tileMemo.size > 60) tileMemo.delete(tileMemo.keys().next().value);
  return p;
}

/* ----- what each mode may use, and how much it likes it ----- */

const YES = /^(yes|designated|permissive|destination|official)$/;
const NO = /^(no|private|use_sidepath)$/;
const ROADS = new Set([
  'residential', 'unclassified', 'tertiary', 'tertiary_link', 'secondary', 'secondary_link',
  'primary', 'primary_link', 'trunk', 'trunk_link', 'service', 'living_street', 'road',
]);

// The most specific access tag present decides, e.g. foot=yes overrides access=private.
function allowed(tags, keys) {
  for (const k of keys) {
    const v = tags[k];
    if (v == null) continue;
    if (YES.test(v)) return true;
    if (NO.test(v)) return false;
  }
  return true;
}

function sidewalk(tags) {
  const v = [tags.sidewalk, tags['sidewalk:both'], tags['sidewalk:left'], tags['sidewalk:right']].filter(Boolean);
  if (v.some((s) => /^(both|left|right|yes)$/.test(s))) return 'yes';
  if (v.includes('separate')) return 'separate';
  if (v.some((s) => /^(no|none)$/.test(s))) return 'no';
  return null;
}

// Walking: cost per meter relative to a footway. Sidewalks (tagged on the road, or drawn as
// their own footways) are preferred; roads whose sidewalks are drawn separately are avoided in
// favor of those separate ways.
const WALK = {
  footway: 1, pedestrian: 1, path: 1.05, living_street: 1, track: 1.1, steps: 1.4, corridor: 1.2,
  cycleway: 1.2, bridleway: 1.3, service: 1.15, residential: 1.1, unclassified: 1.2, road: 1.3,
  tertiary: 1.3, tertiary_link: 1.3, secondary: 1.45, secondary_link: 1.45, primary: 1.7,
  primary_link: 1.7, trunk: 2.5, trunk_link: 2.5,
};
function walkCost(t) {
  const h = t.highway;
  let f = WALK[h];
  if (!f || !allowed(t, ['foot', 'access'])) return 0;
  if (h.startsWith('trunk') && !YES.test(t.foot || '')) return 0;
  if (h === 'footway' && /^(sidewalk|crossing)$/.test(t.footway || '')) f = 0.9;
  if (ROADS.has(h)) {
    const sw = sidewalk(t);
    if (sw === 'yes') f = Math.min(f, 1.05);
    else if (sw === 'separate') f *= 1.6;
    else if (sw === 'no') f *= 1.3;
  }
  if (t.foot === 'designated') f = Math.min(f, 0.95);
  return f;
}

// Cycling: relative cost per meter. Cycleways and bike lanes preferred, busy roads avoided,
// footpaths only where bikes are allowed (otherwise pushing, at a heavy penalty).
const BIKE = {
  cycleway: 0.85, living_street: 1, residential: 1, service: 1.1, unclassified: 1.05, road: 1.2,
  tertiary: 1.15, tertiary_link: 1.15, secondary: 1.3, secondary_link: 1.3, primary: 1.6,
  primary_link: 1.6, trunk: 2.5, trunk_link: 2.5, track: 1.4, path: 1.3, footway: 3, pedestrian: 3,
  bridleway: 3, steps: 8,
};
const LANE = /^(lane|track|opposite_lane|opposite_track|share_busway)$/;
function bikeCost(t) {
  const h = t.highway;
  let f = BIKE[h];
  if (!f || !allowed(t, ['bicycle', 'vehicle', 'access'])) return 0;
  if (h.startsWith('trunk') && !YES.test(t.bicycle || '')) return 0;
  if (/^(footway|pedestrian|path|bridleway)$/.test(h) && YES.test(t.bicycle || '')) f = t.bicycle === 'designated' ? 0.9 : 1.2;
  if ([t.cycleway, t['cycleway:both'], t['cycleway:left'], t['cycleway:right']].some((v) => LANE.test(v || ''))) {
    f = Math.max(0.9, f * 0.8);
  }
  return f;
}

// Driving: seconds per meter at a typical speed for the road, or 90% of a posted limit.
const CAR_KMH = {
  motorway: 100, motorway_link: 60, trunk: 80, trunk_link: 50, primary: 60, primary_link: 45,
  secondary: 50, secondary_link: 40, tertiary: 40, tertiary_link: 35, unclassified: 35,
  residential: 25, living_street: 10, service: 15, road: 25,
};
function maxspeed(v) {
  const m = /^(\d+(?:\.\d+)?)\s*(mph)?$/.exec((v || '').trim());
  return m ? Number(m[1]) * (m[2] ? 1.609 : 1) : null;
}
function carCost(t) {
  const h = t.highway;
  let kmh = CAR_KMH[h];
  if (!kmh || !allowed(t, ['motorcar', 'motor_vehicle', 'vehicle', 'access'])) return 0;
  if (h === 'service' && /^(parking_aisle|driveway|drive-through)$/.test(t.service || '')) kmh = 10;
  const limit = maxspeed(t.maxspeed);
  if (limit) kmh = Math.max(5, limit * 0.9);
  return 3.6 / kmh;
}

const COST = { walk: walkCost, run: walkCost, bike: bikeCost, car: carCost };
// Lowest cost per meter each mode can reach: scales the A* heuristic so it never overestimates.
const MIN_COST = { walk: 0.9, run: 0.9, bike: 0.85, car: 3.6 / 140 };

function directions(t, mode) {
  if (mode === 'walk' || mode === 'run') return { fwd: true, bwd: true };
  const ow = t.oneway;
  if (mode === 'bike') {
    const contra = t['oneway:bicycle'] === 'no' || /^opposite/.test(t.cycleway || '') || /^opposite/.test(t['cycleway:left'] || '');
    if (contra || ow === 'no') return { fwd: true, bwd: true };
  }
  if (ow === '-1' || ow === 'reverse') return { fwd: false, bwd: true };
  if (/^(yes|true|1)$/.test(ow || '')) return { fwd: true, bwd: false };
  const implied = /^(roundabout|circular)$/.test(t.junction || '') || (mode === 'car' && /^motorway/.test(t.highway));
  return implied && ow !== 'no' ? { fwd: true, bwd: false } : { fwd: true, bwd: true };
}

/* ----- graph and search ----- */

function buildGraph(ways, mode) {
  const cost = COST[mode] || walkCost;
  const index = new Map();
  const lat = [];
  const lng = [];
  const adj = [];
  const segs = [];
  const wayOf = new Map(); // "a,b" -> the way that edge is part of, for names along the path
  const node = (id, g) => {
    let i = index.get(id);
    if (i === undefined) {
      i = lat.length;
      index.set(id, i);
      lat.push(g.lat);
      lng.push(g.lon);
      adj.push([]);
    }
    return i;
  };
  for (const w of ways) {
    const f = cost(w.tags);
    if (!f) continue;
    const { fwd, bwd } = directions(w.tags, mode);
    let a = node(w.nodes[0], w.geometry[0]);
    for (let k = 1; k < w.nodes.length; k++) {
      const b = node(w.nodes[k], w.geometry[k]);
      const len = haversine({ lat: lat[a], lng: lng[a] }, { lat: lat[b], lng: lng[b] });
      if (fwd) adj[a].push(b, len * f);
      if (bwd) adj[b].push(a, len * f);
      segs.push({ a, b, fwd, bwd, f, len, way: w });
      wayOf.set(`${a},${b}`, w).set(`${b},${a}`, w);
      a = b;
    }
  }
  return { lat, lng, adj, segs, wayOf };
}

// Nearest point on any usable segment, within maxDist meters.
function snap(g, p, maxDist) {
  const kx = 111320 * Math.cos(p.lat * RAD);
  const ky = 110540;
  let best = null;
  for (const seg of g.segs) {
    const ax = (g.lng[seg.a] - p.lng) * kx;
    const ay = (g.lat[seg.a] - p.lat) * ky;
    const dx = (g.lng[seg.b] - p.lng) * kx - ax;
    const dy = (g.lat[seg.b] - p.lat) * ky - ay;
    const l2 = dx * dx + dy * dy;
    const t = l2 ? clamp(-(ax * dx + ay * dy) / l2, 0, 1) : 0;
    const d2 = (ax + t * dx) ** 2 + (ay + t * dy) ** 2;
    if (!best || d2 < best.d2) best = { seg, t, d2 };
  }
  if (!best || Math.sqrt(best.d2) > maxDist) return null;
  const { seg, t } = best;
  return { seg, t, pt: { lat: g.lat[seg.a] + (g.lat[seg.b] - g.lat[seg.a]) * t, lng: g.lng[seg.a] + (g.lng[seg.b] - g.lng[seg.a]) * t } };
}

// A node part-way along a snapped segment, joined to the segment's ends as its direction allows.
function addVirtual(g, s) {
  const v = g.lat.length;
  g.lat.push(s.pt.lat);
  g.lng.push(s.pt.lng);
  g.adj.push([]);
  const { a, b, fwd, bwd, f, len, way } = s.seg;
  for (const [i, j] of [[a, v], [v, b], [b, v], [v, a]]) g.wayOf.set(`${i},${j}`, way);
  if (fwd) {
    g.adj[a].push(v, s.t * len * f);
    g.adj[v].push(b, (1 - s.t) * len * f);
  }
  if (bwd) {
    g.adj[b].push(v, (1 - s.t) * len * f);
    g.adj[v].push(a, s.t * len * f);
  }
  return v;
}

function astar(g, from, to, minCost) {
  const n = g.lat.length;
  const dist = new Float64Array(n).fill(Infinity);
  const prev = new Int32Array(n).fill(-1);
  const kx = 111320 * Math.cos(g.lat[to] * RAD) * 0.98; // a hair under true distance: stays admissible
  const ky = 110540 * 0.98;
  const h = (i) => Math.hypot((g.lng[i] - g.lng[to]) * kx, (g.lat[i] - g.lat[to]) * ky) * minCost;
  // Binary heap of (priority, node).
  const heapP = [];
  const heapN = [];
  const push = (p, v) => {
    let i = heapP.length;
    heapP.push(p);
    heapN.push(v);
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (heapP[parent] <= p) break;
      heapP[i] = heapP[parent];
      heapN[i] = heapN[parent];
      i = parent;
    }
    heapP[i] = p;
    heapN[i] = v;
  };
  const pop = () => {
    const top = heapN[0];
    const lastP = heapP.pop();
    const lastN = heapN.pop();
    if (heapP.length) {
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        if (l >= heapP.length) break;
        const c = l + 1 < heapP.length && heapP[l + 1] < heapP[l] ? l + 1 : l;
        if (heapP[c] >= lastP) break;
        heapP[i] = heapP[c];
        heapN[i] = heapN[c];
        i = c;
      }
      heapP[i] = lastP;
      heapN[i] = lastN;
    }
    return top;
  };

  dist[from] = 0;
  push(h(from), from);
  const done = new Uint8Array(n);
  while (heapP.length) {
    const u = pop();
    if (done[u]) continue;
    done[u] = 1;
    if (u === to) break;
    const edges = g.adj[u];
    for (let k = 0; k < edges.length; k += 2) {
      const v = edges[k];
      const d = dist[u] + edges[k + 1];
      if (d < dist[v]) {
        dist[v] = d;
        prev[v] = u;
        push(d + h(v), v);
      }
    }
  }
  if (dist[to] === Infinity) return null;
  const nodes = [];
  for (let v = to; v !== -1; v = prev[v]) nodes.push(v);
  nodes.reverse();
  return { nodes, path: nodes.map((v) => ({ lat: g.lat[v], lng: g.lng[v] })), cost: dist[to] };
}

// Meters along a found path by street name and by city, from the tags of the ways it uses.
function namesAlong(g, nodes) {
  const names = { streets: {}, cities: {} };
  for (let k = 1; k < nodes.length; k++) {
    const [u, v] = [nodes[k - 1], nodes[k]];
    const way = g.wayOf.get(`${u},${v}`);
    if (!way) continue;
    const m = haversine({ lat: g.lat[u], lng: g.lng[u] }, { lat: g.lat[v], lng: g.lng[v] });
    addLength(names.streets, way.tags.name || way.tags.ref, m);
    addLength(names.cities, cityOf(way.tags), m);
  }
  return names;
}

/** Routes one segment in the page. Returns { path, seconds, names }, or throws a RoutingError. */
export async function routeLocal(a, b, mode) {
  const d = haversine(a, b);
  const margin = Math.max(400, d * 0.25);
  const midLat = (a.lat + b.lat) / 2;
  const dLat = margin / 110540;
  const dLng = margin / (111320 * Math.cos(midLat * RAD));
  const nw = tileOf(Math.max(a.lat, b.lat) + dLat, Math.min(a.lng, b.lng) - dLng);
  const se = tileOf(Math.min(a.lat, b.lat) - dLat, Math.max(a.lng, b.lng) + dLng);
  const count = (se.x - nw.x + 1) * (se.y - nw.y + 1);
  if (count > MAX_TILES) {
    throw new RoutingError('These waypoints are too far apart for in-browser routing. Add waypoints in between, or switch this route to OSRM.');
  }
  const n = 2 ** TILE_Z;
  const jobs = [];
  for (let x = nw.x; x <= se.x; x++) for (let y = nw.y; y <= se.y; y++) jobs.push(loadTile(((x % n) + n) % n, y));
  const byId = new Map();
  for (const ways of await Promise.all(jobs)) for (const w of ways) byId.set(w.id, w);

  const g = buildGraph([...byId.values()], mode);
  const reach = mode === 'car' ? 600 : 300;
  const s = snap(g, a, reach);
  const e = snap(g, b, reach);
  if (!s || !e) throw new RoutingError(`No ${mode === 'car' ? 'road' : 'path'} within ${reach} m of the ${s ? 'end' : 'start'} of this segment.`);
  const from = addVirtual(g, s);
  const to = addVirtual(g, e);
  if (s.seg === e.seg && ((s.t <= e.t && s.seg.fwd) || (s.t >= e.t && s.seg.bwd))) {
    g.adj[from].push(to, Math.abs(e.t - s.t) * s.seg.len * s.seg.f);
    g.wayOf.set(`${from},${to}`, s.seg.way);
  }
  const found = astar(g, from, to, MIN_COST[mode] || 0.9);
  if (!found) throw new RoutingError('No connected path between these waypoints in the downloaded area. Try OSRM, or add a waypoint.');
  // For driving the search's cost is travel time in seconds; for the others it's a preference.
  return { path: found.path, seconds: mode === 'car' ? found.cost : null, names: namesAlong(g, found.nodes) };
}
