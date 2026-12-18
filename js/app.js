// MapTracer: draw a route waypoint by waypoint on OpenStreetMap layers. Each segment is either a
// straight line or follows OSM ways (via public OSRM, or routed in the page from Overpass data),
// and the route lives in the URL fragment, so the page needs no server or account of its own.

import {
  UNITS,
  clamp,
  cumulative,
  distanceParts,
  elevationAt,
  formatDistance,
  formatElevation,
  gradeAt,
  arrowSpots,
  distanceAt,
  distanceRuns,
  haversine,
  heightRuns,
  numberFormat,
  pointAtDistance,
} from './geo.js';
import { buildHash, encodePoints, parseHash, retitleHash } from './codec.js';
import { computeProfile } from './elevation.js';
import { drawProfile, heightColor } from './profile.js';
import { drawQr, makeQr } from './qr.js';
import { DARK_TILES, DEFAULT_LAYER, LAYERS, OVERLAYS, darkable } from './layers.js';
import { ARROW_PATH, ARROW_SPACING, EXPORT_SIZES, FRAMINGS, renderRouteImage } from './export.js';
import { parseGpx, prepareImport, routeToGpx } from './gpx.js';
import { ICONS } from './icons.js';
import { DEFAULT_MODE, DEFAULT_RUN_KMH, MODES, durationParts, formatDuration, routeMode, timeAt, timeline } from './pace.js';
import {
  DEFAULT_ENGINE,
  ENGINES,
  RoutingError,
  keyLooksValid,
  quotaStatus,
  routeLocal,
  routeOsrm,
  setOverpassKeys,
  testOverpassServer,
} from './routing.js';
import { directionsLink, editLink, isShareUrl, viewLink } from './share.js';
import { BusyError, CancelledError, upstream } from './upstream.js';
import { createLibrary, exportRoutes, parseExport } from './library.js';
import { suggestNames, uniqueName } from './naming.js';

const L = window.L;
const $ = (sel) => document.querySelector(sel);
const ROUTE_COLOR = '#d6246e';
// Read before anything can rewrite the URL: setting up layers fires events that write the fragment.
const initialHash = location.hash;
let started = false;
// A shared link (?share) opens the route to look at: the map, stats and profile, with editing off
// until "Edit this route" (see view mode, below). The page's <head> sets the .viewing class early.
let viewing = isShareUrl(location.href);

/* ---------- per-device preferences (the route itself lives only in the URL) ---------- */

const prefs = {
  get(key) {
    try {
      return JSON.parse(localStorage.getItem(`maptracer.${key}`));
    } catch {
      return null;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(`maptracer.${key}`, JSON.stringify(value));
    } catch {
      /* storage unavailable (private mode): preferences just don't persist */
    }
  },
};

function localeUnits() {
  return /^en-(US|LR)\b|^my\b/i.test(navigator.language || '') ? 'imperial' : 'metric';
}

/* ---------- state ---------- */

const savedOverlays = prefs.get('overlays');
// A new route's settings: this browser's own, whatever the last link said.
const preferredSettings = () => ({
  mode: MODES[prefs.get('mode')] ? prefs.get('mode') : DEFAULT_MODE,
  engine: ENGINES[prefs.get('engine')] ? prefs.get('engine') : DEFAULT_ENGINE,
  follow: prefs.get('follow') === true, // how new segments are drawn
  runKmh: Number(prefs.get('runKmh')) > 0 ? Number(prefs.get('runKmh')) : DEFAULT_RUN_KMH,
  units: UNITS[prefs.get('units')] ? prefs.get('units') : localeUnits(),
});
const state = {
  // { id, lat, lng, name, follow, auto, detour } describe each waypoint and the segment arriving at it:
  // follow: whether it follows OSM ways; auto: whether that came from the default rather than being
  // chosen for this segment; detour: set when an auto segment was straightened (see applyDetourRule).
  points: [],
  title: '',
  ...preferredSettings(),
  layer: LAYERS[prefs.get('layer')] ? prefs.get('layer') : DEFAULT_LAYER,
  overlays: Array.isArray(savedOverlays) ? savedOverlays.filter((k) => OVERLAYS[k]) : [],
  selectedId: null,
  drawing: true,
};
let nextId = 1;
// Saved routes ("My routes", see below): which one is open, if any, and the route as it was opened,
// so a route that's only been looked at isn't saved.
let storage = null;
try {
  storage = window.localStorage;
} catch {
  /* blocked: nothing can be saved */
}
const library = createLibrary(storage || { getItem: () => null, setItem: () => { throw new Error('unavailable'); } });
let currentId = null;
let openedHash = '';
const makePoint = (lat, lng, name = '', follow = state.follow, auto = true) => ({ id: nextId++, lat, lng, name, follow, auto });
const indexOfId = (id) => state.points.findIndex((p) => p.id === id);
const kindOf = (i, n) => (i === 0 ? 'start' : i === n - 1 ? 'end' : 'mid');

/* ---------- undo / redo ---------- */

let undoStack = [];
let undoIndex = -1;
const snapshot = () => ({ points: state.points.map((p) => ({ ...p })), title: state.title });

function pushHistory() {
  const snap = snapshot();
  if (JSON.stringify(snap) === JSON.stringify(undoStack[undoIndex])) return;
  undoStack = undoStack.slice(0, undoIndex + 1);
  undoStack.push(snap);
  if (undoStack.length > 300) undoStack.shift();
  undoIndex = undoStack.length - 1;
  updateButtons();
}

function resetHistory() {
  undoStack = [snapshot()];
  undoIndex = 0;
}

function restore(snap) {
  state.points = snap.points.map((p) => ({ ...p }));
  state.title = snap.title;
  $('#title').value = state.title;
  if (indexOfId(state.selectedId) < 0) state.selectedId = null;
  reconsiderDetours(); // a snapshot may have been straightened under another mode or router
  render();
}

function undo() {
  if (undoIndex > 0) restore(undoStack[--undoIndex]);
}

function redo() {
  if (undoIndex < undoStack.length - 1) restore(undoStack[++undoIndex]);
}

/** Records a route change in the undo history and redraws everything. */
function commit() {
  pushHistory();
  render();
}

/* ---------- map ---------- */

const map = L.map('map', { zoomControl: false, doubleClickZoom: false, maxZoom: 19 }).setView([30, -30], 3);
map.createPane('midpoints').style.zIndex = 590;
map.createPane('arrows').style.zIndex = 450; // over the route, under midpoint handles and waypoints
const hoverPane = map.createPane('hover');
hoverPane.style.zIndex = 650;
hoverPane.style.pointerEvents = 'none';

const tileLayer = (def, className = '') =>
  L.tileLayer(def.url, {
    attribution: def.attribution,
    subdomains: def.subdomains || 'abc',
    maxNativeZoom: def.maxNativeZoom,
    maxZoom: 19,
    crossOrigin: true, // same CORS mode as the image export, so it can reuse cached tiles
    className,
  });
// Base layers that dark tiles apply to carry the class the filter targets.
const baseLayers = Object.fromEntries(Object.entries(LAYERS).map(([k, d]) => [k, tileLayer(d, darkable(k) ? 'darkable-tiles' : '')]));
const overlayLayers = Object.fromEntries(Object.entries(OVERLAYS).map(([k, d]) => [k, tileLayer(d)]));
let applyingHash = false;
let hideSearchResults = () => {}; // replaced once the search control exists

const layersControl = L.control
  .layers(
    Object.fromEntries(Object.entries(LAYERS).map(([k, d]) => [d.name, baseLayers[k]])),
    Object.fromEntries(Object.entries(OVERLAYS).map(([k, d]) => [d.name, overlayLayers[k]])),
    { position: 'topright' },
  )
  .addTo(map);

// Light or dark tiles, or as the system is set, chosen at the foot of the layer list. A viewing
// preference: kept in this browser, not in the link.
const TILE_THEMES = { light: 'Light', dark: 'Dark', system: 'Match system' };
let tileTheme = TILE_THEMES[prefs.get('tiles')] ? prefs.get('tiles') : 'light';
const systemDark = matchMedia('(prefers-color-scheme: dark)');
document.documentElement.style.setProperty('--mt-dark-tiles', DARK_TILES);

function applyTileTheme() {
  const dark = tileTheme === 'dark' || (tileTheme === 'system' && systemDark.matches);
  map.getContainer().classList.toggle('tiles-dark', dark);
}

{
  const list = layersControl.getContainer().querySelector('.leaflet-control-layers-list');
  list.insertAdjacentHTML(
    'beforeend',
    `<div class="leaflet-control-layers-separator"></div>
    <div class="tiles-theme" role="radiogroup" aria-label="Tiles">
      <div class="tiles-theme-title">Tiles</div>
      ${Object.entries(TILE_THEMES)
        .map(([k, label]) => `<label><span><input type="radio" class="leaflet-control-layers-selector" name="tiles-theme" value="${k}"${k === tileTheme ? ' checked' : ''}><span> ${label}</span></span></label>`)
        .join('')}
    </div>`,
  );
  list.querySelector('.tiles-theme').addEventListener('change', (e) => {
    tileTheme = e.target.value;
    prefs.set('tiles', tileTheme);
    applyTileTheme();
  });
  systemDark.addEventListener('change', applyTileTheme);
  applyTileTheme();
}

function setBaseLayer(key) {
  if (!baseLayers[key]) key = DEFAULT_LAYER;
  for (const [k, layer] of Object.entries(baseLayers)) if (k !== key && map.hasLayer(layer)) map.removeLayer(layer);
  if (!map.hasLayer(baseLayers[key])) map.addLayer(baseLayers[key]);
  state.layer = key;
}

function setOverlays(keys) {
  for (const [k, layer] of Object.entries(overlayLayers)) {
    if (keys.includes(k) && !map.hasLayer(layer)) map.addLayer(layer);
    else if (!keys.includes(k) && map.hasLayer(layer)) map.removeLayer(layer);
  }
  state.overlays = Object.keys(overlayLayers).filter((k) => keys.includes(k));
}

map.on('baselayerchange', (e) => {
  const key = Object.keys(baseLayers).find((k) => baseLayers[k] === e.layer);
  if (!key) return;
  state.layer = key;
  if (!applyingHash && !viewing) prefs.set('layer', key);
  writeHash();
});
map.on('overlayadd overlayremove', () => {
  state.overlays = Object.keys(overlayLayers).filter((k) => map.hasLayer(overlayLayers[k]));
  if (!applyingHash && !viewing) prefs.set('overlays', state.overlays);
  writeHash();
});

const zoomControl = L.control.zoom({ position: 'topright' }).addTo(map);

// Zoom to route goes with + and −, and stays when touch screens hide those (pinching zooms).
{
  const fit = L.DomUtil.create('button', '', zoomControl.getContainer());
  fit.type = 'button';
  fit.id = 'fit';
  fit.title = 'Zoom to route';
  fit.setAttribute('aria-label', 'Zoom to route');
  fit.innerHTML = ICONS.fit;
  L.DomEvent.disableClickPropagation(fit);
}

// Drawing on or off, with undo and redo beside it: a stray tap's waypoint on a phone is gone in
// one more tap, without opening the panel.
const EditControl = L.Control.extend({
  options: { position: 'topright' },
  onAdd() {
    const el = L.DomUtil.create('div', 'leaflet-bar mt-bar mt-edit-bar');
    el.innerHTML = `
      <button type="button" id="draw-toggle" aria-pressed="true">${ICONS.pencil}</button>
      <button type="button" id="undo" title="Undo (Ctrl+Z)" aria-label="Undo">${ICONS.undo}</button>
      <button type="button" id="redo" title="Redo (Ctrl+Shift+Z)" aria-label="Redo">${ICONS.redo}</button>`;
    L.DomEvent.disableClickPropagation(el);
    return el;
  },
});

const ToolsControl = L.Control.extend({
  options: { position: 'topright' },
  onAdd() {
    const el = L.DomUtil.create('div', 'leaflet-bar mt-bar');
    el.innerHTML = `
      <button type="button" id="stops-toggle" aria-pressed="false">${ICONS.pin}</button>
      <button type="button" id="locate" title="Go to my location" aria-label="Go to my location">${ICONS.locate}</button>`;
    L.DomEvent.disableClickPropagation(el);
    return el;
  },
});

const RouteButton = L.Control.extend({
  options: { position: 'topleft' },
  onAdd() {
    const el = L.DomUtil.create('button', 'btn mt-route-btn');
    el.type = 'button';
    el.dataset.variant = 'outline';
    el.setAttribute('aria-label', 'Show route panel');
    el.innerHTML = `${ICONS.menu}<span id="route-btn-label">Route</span>`;
    L.DomEvent.disableClickPropagation(el);
    el.addEventListener('click', () => openSidebar(true));
    return el;
  },
});

const SearchControl = L.Control.extend({
  options: { position: 'topleft' },
  onAdd() {
    const el = L.DomUtil.create('div', 'mt-search');
    el.innerHTML = `
      <form role="search">
        <input class="input" type="search" placeholder="Search places, or lat, lng" aria-label="Search places" enterkeyhint="search" autocomplete="off" spellcheck="false">
        <button type="submit" class="btn" data-variant="ghost" data-size="icon-sm" aria-label="Search">${ICONS.search}</button>
      </form>
      <ul class="mt-search-results" hidden></ul>`;
    L.DomEvent.disableClickPropagation(el);
    L.DomEvent.disableScrollPropagation(el);
    setupSearch(el);
    return el;
  },
});

new RouteButton().addTo(map);
new SearchControl().addTo(map);
new EditControl().addTo(map);
new ToolsControl().addTo(map);
let scaleControl = null;

// Route layers: a white casing under the colored line keeps it legible on any base layer,
// and a wide invisible line on top makes it easy to hover.
const casing = L.polyline([], { color: '#fff', weight: 8, opacity: 0.9, interactive: false }).addTo(map);
const routeLine = L.polyline([], { color: ROUTE_COLOR, weight: 4, interactive: false }).addTo(map);
const hitLine = L.polyline([], { color: '#000', opacity: 0, weight: 18, className: 'route-hit' }).addTo(map);
// Display options, kept in this browser (not the link): color the route by elevation or by
// distance (the route again in short colored runs, over the plain line), and direction arrows.
const colorLayer = L.layerGroup().addTo(map);
const arrowLayer = L.layerGroup().addTo(map);
const ROUTE_COLORS = ['elevation', 'distance'];
let routeColor = prefs.get('routeColor') ?? (prefs.get('heightColors') === true ? 'elevation' : '');
if (!ROUTE_COLORS.includes(routeColor)) routeColor = '';
let showArrows = prefs.get('arrows') === true;
const midLayer = L.layerGroup().addTo(map);
const markerLayer = L.layerGroup().addTo(map);
const hoverMarker = L.circleMarker([0, 0], {
  pane: 'hover',
  radius: 6,
  color: '#fff',
  weight: 2.5,
  fillColor: ROUTE_COLOR,
  fillOpacity: 1,
  interactive: false,
});
let markers = new Map(); // point id -> L.Marker
// Viewing, the map marks the start, the finish and named waypoints; the rest show on request.
let showAllStops = false;
let dragging = false;
let lastDragEnd = 0;

map.on('click', (e) => {
  hideSearchResults();
  // A click lands right after some drags end; don't turn it into a waypoint.
  if (viewing || !state.drawing || dragging || performance.now() - lastDragEnd < 300) return;
  state.points.push(makePoint(e.latlng.lat, e.latlng.lng));
  commit();
  const list = $('#waypoints');
  list.scrollTop = list.scrollHeight;
});
map.on('zoomend', () => {
  renderMidpoints();
  updateMarkerDensity();
});
map.on('moveend', () => {
  renderArrows(); // spaced on screen, and only drawn near the view
  if (viewing) return; // where the editor opens next is up to the editor
  const c = map.getCenter();
  prefs.set('view', { lat: +c.lat.toFixed(5), lng: +c.lng.toFixed(5), zoom: map.getZoom() });
});

hitLine.on('mousemove', (e) => {
  if (!dragging) setHover(distanceAlongRoute(e.latlng));
});
hitLine.on('mouseout', clearHover);

function fitRoute(animate = true) {
  const pts = geom.line.length ? geom.line : state.points;
  if (!pts.length) return;
  if (pts.length === 1) {
    map.setView([pts[0].lat, pts[0].lng], Math.max(map.getZoom(), 14), { animate });
    return;
  }
  // A phone's smaller map gets a narrower margin, so the route isn't left a size too small.
  const size = map.getSize();
  const pad = Math.min(48, Math.round(Math.min(size.x, size.y) * 0.08));
  map.fitBounds(L.latLngBounds(pts.map((p) => [p.lat, p.lng])), { padding: [pad, pad], maxZoom: 17, animate });
}

// Distance along the route of the point on it nearest to `latlng` (measured on screen).
function distanceAlongRoute(latlng) {
  const pts = geom.line;
  const cum = geom.cum;
  const P = map.latLngToLayerPoint(latlng);
  let best = Infinity;
  let bestD = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    const A = map.latLngToLayerPoint([pts[i].lat, pts[i].lng]);
    const B = map.latLngToLayerPoint([pts[i + 1].lat, pts[i + 1].lng]);
    const abx = B.x - A.x;
    const aby = B.y - A.y;
    const len2 = abx * abx + aby * aby;
    const t = len2 ? clamp(((P.x - A.x) * abx + (P.y - A.y) * aby) / len2, 0, 1) : 0;
    const dist2 = (A.x + t * abx - P.x) ** 2 + (A.y + t * aby - P.y) ** 2;
    if (dist2 < best) {
      best = dist2;
      bestD = cum[i] + t * (cum[i + 1] - cum[i]);
    }
  }
  return bestD;
}

/* ---------- segments: straight lines, or paths along OSM ways ---------- */

// Routed paths by segment: key -> { status: 'pending' | 'ok' | 'error', path, error }.
const routes = new Map();
const legKey = (a, b) =>
  `${state.engine}|${routeMode(state.mode)}|${a.lat.toFixed(6)},${a.lng.toFixed(6)}|${b.lat.toFixed(6)},${b.lng.toFixed(6)}`;

/** How segment i (point i - 1 to point i) is drawn: kind 'line', 'path', 'pending' or 'error'. */
function legOf(i) {
  const b = state.points[i];
  if (!b.follow) return b.detour ? { kind: 'detour', detour: b.detour } : { kind: 'line' };
  const r = routes.get(legKey(state.points[i - 1], b));
  if (r?.status === 'ok') return { kind: 'path', path: r.path, seconds: r.seconds, names: r.names };
  return { kind: r?.status === 'error' ? 'error' : 'pending', error: r?.error };
}

function routingBusy() {
  for (let i = 1; i < state.points.length; i++) if (legOf(i).kind === 'pending') return true;
  return false;
}

/** Keys of the segments that follow paths now. */
function followKeys() {
  const keys = new Set();
  for (let i = 1; i < state.points.length; i++) if (state.points[i].follow) keys.add(legKey(state.points[i - 1], state.points[i]));
  return keys;
}

// Whether a segment of the route is being routed (not just dragged and yet to be asked for).
function routingInFlight() {
  for (const key of followKeys()) if (routes.get(key)?.status === 'pending') return true;
  return false;
}

// The whole route as one line (waypoints plus any paths between them), where each waypoint
// falls in it, and distances along it. Pending or failed segments are straight for now.
let geom = { line: [], wpIndex: [], cum: [], wpCum: [], total: 0, key: '' };
function updateGeometry() {
  const line = [];
  const wpIndex = [];
  const add = (p) => {
    const last = line[line.length - 1];
    if (!last || last.lat !== p.lat || last.lng !== p.lng) line.push({ lat: p.lat, lng: p.lng });
  };
  state.points.forEach((p, i) => {
    if (i > 0) {
      const leg = legOf(i);
      if (leg.kind === 'path') leg.path.forEach(add);
    }
    add(p);
    wpIndex.push(line.length - 1);
  });
  const cum = cumulative(line);
  geom = {
    line,
    wpIndex,
    cum,
    wpCum: wpIndex.map((k) => cum[k]),
    total: cum.length ? cum[cum.length - 1] : 0,
    key: line.length ? encodePoints(line) : '',
  };
}

/** Starts routing every segment that should follow OSM ways and hasn't been routed yet. */
function scheduleRouting() {
  const pts = state.points;
  const runs = []; // consecutive segments, so OSRM can route them in one request
  for (let i = 1; i < pts.length; i++) {
    if (!pts[i].follow) continue;
    const key = legKey(pts[i - 1], pts[i]);
    if (routes.has(key)) continue;
    routes.set(key, { status: 'pending' });
    const at = ({ lat, lng }) => ({ lat, lng });
    const run = runs[runs.length - 1];
    if (run && run.end === i - 1) {
      run.points.push(at(pts[i]));
      run.keys.push(key);
      run.end = i;
    } else runs.push({ points: [at(pts[i - 1]), at(pts[i])], keys: [key], end: i });
  }
  const { engine, mode } = state;
  const settle = (key, result) =>
    routes.set(key, result.path ? { status: 'ok', path: result.path, seconds: result.seconds, names: result.names } : { status: 'error', error: result.error });
  const failure = (err) => {
    if (!(err instanceof RoutingError)) console.error(err);
    return { error: err instanceof RoutingError ? err.message : 'Routing failed unexpectedly.' };
  };
  for (const run of runs) {
    if (engine === 'osrm') {
      // Undone or moved before its turn: no request. Asked for again if it comes back.
      const isWanted = () => {
        const now = followKeys();
        return run.keys.some((k) => now.has(k));
      };
      routeOsrm(run.points, mode, isWanted)
        .catch((err) => (err instanceof CancelledError ? null : run.keys.map(() => failure(err))))
        .then((results) => {
          if (results) {
            results.forEach((r, k) => settle(run.keys[k], r));
            return routed(results);
          }
          for (const key of run.keys) routes.delete(key);
          if (isWanted()) scheduleRouting();
          renderStats();
        });
    } else {
      run.keys.forEach((key, k) => {
        routeLocal(run.points[k], run.points[k + 1], mode)
          .catch(failure)
          .then((r) => {
            settle(key, r);
            routed([r]);
          });
      });
    }
  }
  while (routes.size > 600) {
    const old = [...routes.keys()].find((k) => routes.get(k).status !== 'pending');
    if (!old) break;
    routes.delete(old);
  }
}

let routedFrame = 0;
function routed(results) {
  const failed = results.find((r) => r.error);
  if (failed) {
    toast('Couldn’t follow paths', { description: failed.error, category: 'warning', action: { label: 'Retry', run: retryRouting } });
  }
  cancelAnimationFrame(routedFrame);
  routedFrame = requestAnimationFrame(renderRouted);
}

const DETOUR_MIN_EXTRA_M = 100;
const detourLimit = () => {
  const v = Number(prefs.get('detourLimit') ?? 1.5);
  return Number.isFinite(v) ? v : 1.5;
};

/**
 * A segment that follows paths only because that's the default, but whose path is much longer
 * than the straight line, usually means OSM is missing a crossing or path there. Such segments
 * start out straight instead; clicking a segment's badge then follows paths regardless.
 * Returns the numbers of the waypoints whose segments were straightened.
 */
function applyDetourRule() {
  const limit = detourLimit();
  const straightened = [];
  if (!limit) return straightened;
  for (let i = 1; i < state.points.length; i++) {
    const a = state.points[i - 1];
    const p = state.points[i];
    if (!p.follow || !p.auto) continue;
    const r = routes.get(legKey(a, p));
    if (r?.status !== 'ok') continue;
    const straight = haversine(a, p);
    const along = cumulative([a, ...r.path, p]).at(-1);
    if (straight > 0 && along >= straight * limit && along - straight >= DETOUR_MIN_EXTRA_M) {
      p.follow = false;
      p.detour = along / straight;
      straightened.push(i + 1);
    }
  }
  if (straightened.length) {
    const which = straightened.length === 1 ? `The segment to waypoint ${straightened[0]} is` : `${straightened.length} segments are`;
    toast(`${which} drawn straight`, {
      description: 'Following paths would be a long detour, which usually means a crossing or path is missing from the map. Click a segment’s badge in the list to follow paths anyway.',
      duration: 8000,
    });
  }
  return straightened;
}

// Segments straightened by the detour rule get another chance when the routing changes.
function reconsiderDetours() {
  for (const p of state.points) {
    if (p.auto && p.detour) {
      p.follow = true;
      delete p.detour;
    }
  }
}

function retryRouting() {
  for (const [key, r] of routes) if (r.status === 'error') routes.delete(key);
  scheduleRouting();
  renderRouted();
}

async function waitForRouting(timeoutMs = 90000) {
  const end = Date.now() + timeoutMs;
  while (routingBusy() && Date.now() < end) await new Promise((r) => setTimeout(r, 200));
}

const ROUTING_CREDIT = {
  osrm: 'Routing: <a href="https://routing.openstreetmap.de/about.html" target="_blank" rel="noopener">FOSSGIS OSRM</a> · <a href="https://www.openstreetmap.org/fixthemap" target="_blank" rel="noopener">Fix the map</a>',
  local:
    'Paths: OSM data via Overpass · <a href="https://overpass.private.coffee/#privacy" target="_blank" rel="noopener">Private.coffee privacy</a> · <a href="https://www.openstreetmap.org/fixthemap" target="_blank" rel="noopener">Fix the map</a>',
};
let shownCredit = null;
const followsAny = () => state.points.some((p, i) => i > 0 && p.follow);

// The routing service's credit (and OSRM's "fix the map" link) shows while any segment uses it.
function syncRoutingCredit() {
  const want = followsAny() ? ROUTING_CREDIT[state.engine] : null;
  if (want === shownCredit) return;
  if (shownCredit) map.attributionControl.removeAttribution(shownCredit);
  if (want) map.attributionControl.addAttribution(want);
  shownCredit = want;
}

/* ---------- rendering ---------- */

function render() {
  applyDetourRule();
  scheduleRouting();
  updateGeometry();
  renderRoute();
  renderMarkers();
  renderMidpoints();
  renderList();
  scheduleElevation();
  renderStats();
  renderProfile();
  writeHash();
  updateButtons();
  syncRouteControls();
  renderSummary();
}

// The cheap subset, run on every pointer move while a waypoint is dragged.
function renderLive() {
  updateGeometry();
  renderRoute();
  renderStats();
  renderListMetrics();
}

// After a segment is routed: everything except rebuilding the markers and the list, which
// would interrupt a drag or someone typing a name.
function renderRouted() {
  if (dragging) return; // the drag's end redraws everything
  if (applyDetourRule().length) {
    writeHash();
    syncRouteControls();
  }
  updateGeometry();
  renderRoute();
  renderMidpoints();
  renderListMetrics();
  scheduleElevation();
  renderStats();
  renderProfile();
  if (currentId && !viewing && !routingBusy()) library.update(currentId, { distance: geom.total });
}

const legLayer = L.layerGroup().addTo(map); // dashes over segments still routing, or that failed

function renderRoute() {
  const ll = geom.line.map((p) => [p.lat, p.lng]);
  casing.setLatLngs(ll);
  routeLine.setLatLngs(ll);
  hitLine.setLatLngs(ll);
  renderRouteColors();
  renderArrows();
  legLayer.clearLayers();
  for (let i = 1; i < state.points.length; i++) {
    const { kind } = legOf(i);
    if (kind !== 'pending' && kind !== 'error') continue;
    const a = state.points[i - 1];
    const b = state.points[i];
    const style =
      kind === 'pending'
        ? { color: '#fff', weight: 3, dashArray: '2 9', interactive: false }
        : { color: '#f08c00', weight: 4, dashArray: '8 8', interactive: false };
    L.polyline([[a.lat, a.lng], [b.lat, b.lng]], style).addTo(legLayer);
  }
  syncRoutingCredit();
}

// The route's color at distance d along it, for arrows and the hover dot.
function routeColorAt(d) {
  if (routeColor === 'distance' && geom.total > 0) return heightColor(d / geom.total);
  if (routeColor === 'elevation' && elevReady() && elev.max != null) {
    const e = elevationAt(elev.samples, d);
    if (e != null) return heightColor(elev.max > elev.min ? (e - elev.min) / (elev.max - elev.min) : 0.5);
  }
  return ROUTE_COLOR;
}

// By distance the colors follow every change, even mid-drag; by elevation they wait for the profile
// of the route's current shape, and the route shows plain until then. The runs' polylines are
// reused, so a drag only moves them.
let colorLines = [];
let colorKey = '';
function renderRouteColors() {
  const byElevation = routeColor === 'elevation' && elevReady() && elev.samples?.length > 1;
  const byDistance = routeColor === 'distance' && geom.line.length > 1;
  const key = byElevation ? `e${elev.key}` : byDistance ? `d${geom.key}` : '';
  if (key === colorKey) return;
  colorKey = key;
  const runs = byElevation ? heightRuns(elev.points, elev.cum, elev.samples) : byDistance ? distanceRuns(geom.line, geom.cum) : [];
  runs.forEach(({ t, points }, i) => {
    const ll = points.map((p) => [p.lat, p.lng]);
    const color = heightColor(t);
    if (colorLines[i]) colorLines[i].setLatLngs(ll).setStyle({ color });
    else colorLines[i] = L.polyline(ll, { color, weight: 4.5, opacity: 1, interactive: false }).addTo(colorLayer);
  });
  for (const extra of colorLines.splice(runs.length)) colorLayer.removeLayer(extra);
  legLayer.eachLayer((l) => l.bringToFront()); // keep pending and failed segments' dashes visible
}

// Direction arrows about ARROW_SPACING pixels apart, laid out per leg so none lands on a waypoint
// or a midpoint handle (see arrowSpots); only those near the view are drawn.
const ARROW_ICON = L.divIcon({
  className: 'route-arrow',
  html: `<svg viewBox="-7 -7 14 14" width="18" height="18" aria-hidden="true"><path d="${ARROW_PATH}"/></svg>`,
  iconSize: [18, 18],
  iconAnchor: [9, 9],
});
const MAX_ARROWS = 600;
let arrowMarkers = [];
function renderArrows() {
  const shown = [];
  if (showArrows && geom.line.length > 1) {
    const xy = geom.line.map((p) => {
      const q = map.latLngToLayerPoint([p.lat, p.lng]);
      return [q.x, q.y];
    });
    const origin = map.getPixelOrigin();
    const view = map.getPixelBounds();
    const pad = 100;
    for (const a of arrowSpots(xy, geom.wpIndex, ARROW_SPACING)) {
      const x = a.x + origin.x;
      const y = a.y + origin.y;
      if (x < view.min.x - pad || x > view.max.x + pad || y < view.min.y - pad || y > view.max.y + pad) continue;
      shown.push(a);
      if (shown.length === MAX_ARROWS) break;
    }
  }
  shown.forEach((a, i) => {
    const ll = map.layerPointToLatLng([a.x, a.y]);
    if (!arrowMarkers[i]) arrowMarkers[i] = L.marker(ll, { icon: ARROW_ICON, pane: 'arrows', interactive: false, keyboard: false }).addTo(arrowLayer);
    else arrowMarkers[i].setLatLng(ll);
    const svg = arrowMarkers[i].getElement()?.firstElementChild;
    if (svg) {
      svg.style.transform = `rotate(${a.angle}rad)`;
      svg.style.fill = routeColorAt(distanceAt(geom.cum, a.at));
    }
  });
  for (const extra of arrowMarkers.splice(shown.length)) arrowLayer.removeLayer(extra);
}

function markerIcon(i, n, selected) {
  return L.divIcon({
    className: 'wp-marker',
    html: `<div class="wp-dot wp-${kindOf(i, n)}${selected ? ' is-selected' : ''}">${i + 1}</div>`,
    iconSize: [26, 26],
    iconAnchor: [13, 13],
  });
}

function renderMarkers() {
  markerLayer.clearLayers();
  markers = new Map();
  const n = state.points.length;
  state.points.forEach((p, i) => {
    if (viewing && !(showAllStops || i === 0 || i === n - 1 || p.name)) return;
    const selected = p.id === state.selectedId;
    const m = L.marker([p.lat, p.lng], {
      icon: markerIcon(i, n, selected),
      draggable: !viewing,
      interactive: !viewing || Boolean(p.name), // viewing, only to show a name
      autoPan: true,
      keyboard: false,
      zIndexOffset: selected ? 1000 : 0,
    });
    if (p.name) m.bindTooltip(p.name, { direction: 'top', offset: [0, -14] });
    markers.set(p.id, m);
    markerLayer.addLayer(m);
    if (viewing) return;
    m.on('click', () => select(p.id, { scroll: true }));
    m.on('contextmenu', (e) => {
      L.DomEvent.preventDefault(e.originalEvent);
      removePoint(p.id);
    });
    m.on('dragstart', () => {
      dragging = true;
      clearHover();
      midLayer.clearLayers();
      select(p.id);
    });
    m.on('drag', (e) => {
      const ll = e.target.getLatLng();
      p.lat = ll.lat;
      p.lng = ll.lng;
      renderLive();
    });
    m.on('dragend', endDrag);
  });
  updateMarkerDensity();
}

// Waypoints crowded together on screen show as small dots, so a dense route (an imported track, or
// any route zoomed out) stays readable. The start, the end and the selected waypoint stay in full,
// and a dot shows its number again on hover.
const CROWDED_PX = 30;
function updateMarkerDensity() {
  const n = state.points.length;
  const shown = [...state.points.keys()].filter((i) => markers.has(state.points[i].id)); // all, unless viewing
  const at = shown.map((i) => map.latLngToLayerPoint([state.points[i].lat, state.points[i].lng]));
  const near = (k, j) => j >= 0 && j < shown.length && at[k].distanceTo(at[j]) < CROWDED_PX;
  shown.forEach((i, k) => {
    const p = state.points[i];
    const dot = markers.get(p.id).getElement()?.querySelector('.wp-dot');
    const compact = i > 0 && i < n - 1 && p.id !== state.selectedId && (near(k, k - 1) || near(k, k + 1));
    dot?.classList.toggle('is-compact', compact);
  });
}

function endDrag() {
  dragging = false;
  lastDragEnd = performance.now();
  commit();
}

const midIcon = L.divIcon({ className: 'mid-marker', html: '<div class="mid-dot"></div>', iconSize: [20, 20], iconAnchor: [10, 10] });

// Handles halfway along each segment: click one, or drag it, to insert a waypoint there.
function renderMidpoints() {
  midLayer.clearLayers();
  if (dragging || viewing) return;
  const pts = state.points;
  for (let i = 1; i < pts.length; i++) {
    const length = geom.wpCum[i] - geom.wpCum[i - 1];
    const lat = (pts[i - 1].lat + pts[i].lat) / 2;
    const metersPerPixel = (40075016.686 * Math.cos((lat * Math.PI) / 180)) / 2 ** (map.getZoom() + 8);
    if (length / metersPerPixel < 56) continue; // too short on screen to fit a handle
    const mid = pointAtDistance(geom.line, geom.cum, geom.wpCum[i - 1] + length / 2);
    const { follow, auto } = pts[i]; // both halves of a split segment keep its kind
    const handle = L.marker([mid.lat, mid.lng], {
      icon: midIcon,
      draggable: true,
      pane: 'midpoints',
      keyboard: false,
      title: 'Click or drag to add a waypoint here',
    });
    let inserted = null;
    handle.on('click', () => {
      state.points.splice(i, 0, makePoint(mid.lat, mid.lng, '', follow, auto));
      commit();
    });
    handle.on('dragstart', () => {
      dragging = true;
      clearHover();
      inserted = makePoint(mid.lat, mid.lng, '', follow, auto);
      state.points.splice(i, 0, inserted);
      state.selectedId = inserted.id;
      for (const other of midLayer.getLayers()) if (other !== handle) midLayer.removeLayer(other);
      handle.getElement()?.classList.add('is-dragging');
      renderMarkers();
      renderList();
      renderLive();
    });
    handle.on('drag', (e) => {
      const ll = e.target.getLatLng();
      inserted.lat = ll.lat;
      inserted.lng = ll.lng;
      markers.get(inserted.id)?.setLatLng(ll);
      renderLive();
    });
    handle.on('dragend', endDrag);
    midLayer.addLayer(handle);
  }
}

function select(id, { pan = false, scroll = false } = {}) {
  state.selectedId = id;
  for (const [pid, m] of markers) {
    m.getElement()?.querySelector('.wp-dot')?.classList.toggle('is-selected', pid === id);
    m.setZIndexOffset(pid === id ? 1000 : 0);
  }
  for (const li of $('#waypoints').children) li.classList.toggle('is-selected', Number(li.dataset.id) === id);
  updateMarkerDensity();
  const p = state.points[indexOfId(id)];
  if (!p) return;
  if (pan && !map.getBounds().pad(-0.15).contains([p.lat, p.lng])) map.panTo([p.lat, p.lng]);
  if (scroll) document.querySelector(`.wp[data-id="${id}"]`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function highlightMarker(id) {
  for (const [pid, m] of markers) m.getElement()?.querySelector('.wp-dot')?.classList.toggle('is-hover', pid === id);
}

function removePoint(id) {
  const i = indexOfId(id);
  if (i < 0) return;
  state.points.splice(i, 1);
  if (state.selectedId === id) state.selectedId = null;
  commit();
}

// Switches the segment arriving at a waypoint between a straight line and following paths.
function toggleLeg(id) {
  const i = indexOfId(id);
  if (i < 1) return;
  const p = state.points[i];
  p.follow = !p.follow;
  p.auto = false; // chosen for this segment, so the detour rule leaves it alone
  delete p.detour;
  const key = legKey(state.points[i - 1], p);
  if (routes.get(key)?.status === 'error') routes.delete(key); // try again
  commit();
}

function movePoint(from, to) {
  const [p] = state.points.splice(from, 1);
  state.points.splice(to, 0, p);
  commit();
}

/* ---------- sidebar: stats ---------- */

function setStat(sel, value, unit = '') {
  const el = $(sel);
  el.replaceChildren(value);
  el.classList.toggle('is-long', value.length > 5); // e.g. "20,791" needs a smaller size to fit
  if (unit) {
    const small = document.createElement('small');
    small.textContent = unit;
    el.append(small);
  }
}

// Moving time along the route as [{d, t}]. Walking and cycling come from the elevation profile;
// driving takes each road-following segment's time from its router (which knows road speeds)
// and times straight segments at a flat average.
function currentTimeline() {
  if (state.mode !== 'car') return timeline(state.mode, elevReady() ? elev.samples : null, geom.total, state.runKmh);
  const out = [{ d: 0, t: 0 }];
  for (let i = 1; i < state.points.length; i++) {
    const length = geom.wpCum[i] - geom.wpCum[i - 1];
    const leg = legOf(i);
    const seconds = leg.kind === 'path' && leg.seconds != null ? leg.seconds : timeline('car', null, length)[1].t;
    out.push({ d: geom.wpCum[i], t: out[out.length - 1].t + seconds });
  }
  return out;
}

function movingTime() {
  const line = currentTimeline();
  return line[line.length - 1].t;
}

function renderStats() {
  const dist = distanceParts(geom.total, state.units);
  setStat('#stat-dist', dist.value, dist.unit);
  const u = UNITS[state.units];
  const n = state.points.length;
  for (const [sel, key] of [
    ['#stat-up', 'up'],
    ['#stat-down', 'down'],
  ]) {
    if (n >= 2 && elevReady()) setStat(sel, numberFormat(0).format(elev[key] * u.elevPerM), u.elev);
    else setStat(sel, n >= 2 && elev.status === 'loading' ? '…' : '—');
  }
  // Walking and cycling times depend on the climbs, so wait for elevation; driving doesn't.
  const waiting = routingBusy() || (state.mode !== 'car' && elev.status === 'loading');
  if (n < 2) setStat('#stat-time', '—');
  else if (waiting) setStat('#stat-time', '…');
  else {
    const t = durationParts(movingTime());
    setStat('#stat-time', t.value, t.unit);
  }
  $('#route-btn-label').textContent = n ? `${dist.value} ${dist.unit}` : 'Route';
  $('#routing-chip').hidden = !routingInFlight();
}

/* ---------- sidebar: waypoint list ---------- */

const listEl = $('#waypoints');
const placeholderName = (i, n) => (i === 0 ? 'Start' : i === n - 1 ? 'Finish' : `Waypoint ${i + 1}`);

function renderList() {
  const n = state.points.length;
  listEl.replaceChildren(
    ...state.points.map((p, i) => {
      const li = document.createElement('li');
      li.className = 'wp' + (p.id === state.selectedId ? ' is-selected' : '');
      li.dataset.id = p.id;
      li.innerHTML = `
        <button type="button" class="wp-grip" title="Drag to reorder (or focus and press ↑ ↓)" aria-label="Move waypoint ${i + 1}">${ICONS.grip}</button>
        <span class="wp-badge wp-${kindOf(i, n)}" aria-hidden="true">${i + 1}</span>
        <div class="wp-body">
          <input class="wp-name" type="text" maxlength="60" spellcheck="false" autocomplete="off" aria-label="Name of waypoint ${i + 1}">
          <div class="wp-meta"><span class="wp-cum" title="Distance from start"></span><button type="button" class="badge wp-leg" data-variant="outline"></button><span class="wp-elev" title="Elevation"></span></div>
        </div>
        <button type="button" class="btn wp-del" data-variant="ghost" data-size="icon-sm" aria-label="Delete waypoint ${i + 1}">${ICONS.x}</button>`;
      const input = li.querySelector('.wp-name');
      input.value = p.name;
      input.placeholder = placeholderName(i, n);
      return li;
    }),
  );
  $('#wp-count').textContent = n;
  $('#empty').hidden = n > 0;
  renderListMetrics();
}

const LEG_VARIANT = { path: 'secondary', line: 'outline', detour: 'outline', pending: 'outline', error: 'destructive' };
const LEG_TITLE = {
  line: () => 'Straight line from the previous waypoint. Click to follow paths instead.',
  detour: (leg) =>
    `Drawn straight: following paths would be ${leg.detour.toFixed(1)}× longer, which usually means a crossing or path is missing from the map. Click to follow paths anyway.`,
  path: () => `Follows ${MODES[state.mode].activity.toLowerCase()} paths (${ENGINES[state.engine].label}). Click for a straight line.`,
  pending: () => 'Finding a path… Click for a straight line instead.',
  error: (leg) => `Couldn’t follow paths: ${leg.error} Click for a straight line.`,
};

function renderListMetrics() {
  const cum = geom.wpCum;
  const wpElev = elevReady() ? elev.wp : null;
  const items = listEl.children;
  state.points.forEach((p, i) => {
    const li = items[i];
    if (!li) return;
    li.querySelector('.wp-cum').textContent = formatDistance(cum[i], state.units, { auto: false });
    const legEl = li.querySelector('.wp-leg');
    legEl.hidden = i === 0;
    if (i > 0) {
      const leg = legOf(i);
      legEl.dataset.kind = leg.kind;
      legEl.dataset.variant = LEG_VARIANT[leg.kind];
      legEl.innerHTML = `${leg.kind === 'line' || leg.kind === 'detour' ? ICONS.straight : ICONS.path}<span></span>`;
      legEl.lastChild.textContent = `+${formatDistance(cum[i] - cum[i - 1], state.units)}`;
      legEl.title = LEG_TITLE[leg.kind](leg);
      legEl.setAttribute('aria-label', legEl.title);
    }
    const e = wpElev?.[i];
    li.querySelector('.wp-elev').textContent = e != null ? formatElevation(e, state.units) : '';
    li.querySelector('.wp-meta').dataset.coords = `${p.lat.toFixed(5)}, ${p.lng.toFixed(5)}`;
  });
}

const idOf = (el) => Number(el.closest('.wp')?.dataset.id);

listEl.addEventListener('click', (e) => {
  const li = e.target.closest('.wp');
  if (!li) return;
  if (e.target.closest('.wp-del')) removePoint(idOf(li));
  else if (e.target.closest('.wp-leg')) toggleLeg(idOf(li));
  else if (!e.target.closest('.wp-grip, .wp-name')) select(idOf(li), { pan: true });
});
listEl.addEventListener('focusin', (e) => {
  if (e.target.matches('.wp-name')) select(idOf(e.target), { pan: true });
});
listEl.addEventListener('input', (e) => {
  if (!e.target.matches('.wp-name')) return;
  const p = state.points[indexOfId(idOf(e.target))];
  if (!p) return;
  p.name = e.target.value.trim();
  writeHashSoon();
});
listEl.addEventListener('change', (e) => {
  if (!e.target.matches('.wp-name')) return;
  pushHistory();
  writeHash();
  renderMarkers(); // refresh name tooltips
});
listEl.addEventListener('keydown', (e) => {
  if (e.target.matches('.wp-name') && (e.key === 'Enter' || e.key === 'Escape')) {
    e.target.blur();
  } else if (e.target.matches('.wp-grip') && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
    e.preventDefault();
    const from = indexOfId(idOf(e.target));
    const to = from + (e.key === 'ArrowUp' ? -1 : 1);
    if (from < 0 || to < 0 || to >= state.points.length) return;
    movePoint(from, to);
    listEl.children[to]?.querySelector('.wp-grip').focus();
  }
});
listEl.addEventListener('pointerover', (e) => highlightMarker(idOf(e.target) || null));
listEl.addEventListener('pointerleave', () => highlightMarker(null));
listEl.addEventListener('pointerdown', (e) => {
  const grip = e.target.closest('.wp-grip');
  if (grip && e.button === 0) startReorder(e, grip);
});

// Drag-to-reorder with pointer events, so it works for mouse, pen and touch alike.
function startReorder(e, grip) {
  const li = grip.closest('.wp');
  const items = [...listEl.children];
  const from = items.indexOf(li);
  if (from < 0 || items.length < 2) return;
  e.preventDefault();
  grip.setPointerCapture(e.pointerId);

  const listTop = listEl.getBoundingClientRect().top;
  const startScroll = listEl.scrollTop;
  // Item centers in list-content coordinates, measured once before anything moves.
  const rects = items.map((el) => el.getBoundingClientRect());
  const centers = rects.map((r) => r.top - listTop + startScroll + r.height / 2);
  const slot = rects[1].top - rects[0].top || rects[from].height;
  const startY = e.clientY;
  let lastY = e.clientY;
  let to = from;
  let raf = 0;

  li.classList.add('is-dragging');
  listEl.classList.add('is-reordering');

  const update = () => {
    const dy = lastY - startY + (listEl.scrollTop - startScroll);
    li.style.transform = `translateY(${dy}px)`;
    const center = centers[from] + dy;
    to = centers.filter((c, j) => j !== from && c < center).length;
    items.forEach((el, j) => {
      if (j === from) return;
      const shift = from < to && j > from && j <= to ? -slot : to < from && j >= to && j < from ? slot : 0;
      el.style.transform = shift ? `translateY(${shift}px)` : '';
    });
  };
  // Scroll the list while the pointer is held near its top or bottom edge.
  const autoScroll = () => {
    const r = listEl.getBoundingClientRect();
    const edge = 40;
    const v = lastY < r.top + edge ? lastY - (r.top + edge) : lastY > r.bottom - edge ? lastY - (r.bottom - edge) : 0;
    if (v) {
      listEl.scrollTop += clamp(v / 3, -14, 14);
      update();
    }
    raf = requestAnimationFrame(autoScroll);
  };
  raf = requestAnimationFrame(autoScroll);

  const onMove = (ev) => {
    lastY = ev.clientY;
    update();
  };
  const onUp = () => {
    cancelAnimationFrame(raf);
    grip.removeEventListener('pointermove', onMove);
    grip.removeEventListener('pointerup', onUp);
    grip.removeEventListener('pointercancel', onUp);
    items.forEach((el) => (el.style.transform = ''));
    li.classList.remove('is-dragging');
    listEl.classList.remove('is-reordering');
    if (to !== from) movePoint(from, to);
  };
  grip.addEventListener('pointermove', onMove);
  grip.addEventListener('pointerup', onUp);
  grip.addEventListener('pointercancel', onUp);
}

/* ---------- URL fragment ---------- */

let lastHash = null;
let hashTimer = 0;

function writeHash() {
  clearTimeout(hashTimer);
  hashTimer = 0;
  if (!started) return;
  document.title = state.title ? `${state.title} · MapTracer` : 'MapTracer';
  const h = buildHash(state);
  if (h === lastHash) return;
  lastHash = h;
  if (!viewing) {
    prefs.set('lastRoute', h); // reopened from the home screen, the app has no URL to restore from
    autosave(h);
  }
  // replaceState, not location.hash: no history entry per edit, and no hashchange event. The
  // entry's state (which saved route it is) stays.
  history.replaceState(history.state, '', `${location.pathname}${location.search}${h ? '#' + h : ''}`);
  syncMovedBanner();
}

function writeHashSoon() {
  clearTimeout(hashTimer);
  hashTimer = setTimeout(writeHash, 400);
}

/**
 * Loads the route in a fragment, as the saved route `routeId` if it's one (by default, the one
 * this history entry was opened as). Returns true if it held any waypoints.
 */
function applyHash(hash, routeId = history.state?.routeId) {
  let parsed = null;
  try {
    parsed = parseHash(hash);
  } catch (err) {
    console.warn(err);
    toast('The route in this link couldn’t be read.');
  }
  applyParsed(parsed);
  attachSaved(routeId);
  resetHistory();
  render();
  return state.points.length > 0;
}

// Puts a parsed link's route and settings into the state (without redrawing).
function applyParsed(parsed) {
  applyingHash = true;
  state.points = parsed
    ? parsed.points.map((p, i) => makePoint(p.lat, p.lng, parsed.names[i] || '', i > 0 && parsed.follow[i - 1], false))
    : [];
  state.title = parsed?.title || '';
  state.selectedId = null;
  if (parsed) {
    // A link's settings are its own: anything it leaves out is the default, whatever this browser prefers.
    state.units = parsed.units;
    state.mode = MODES[parsed.mode] ? parsed.mode : DEFAULT_MODE;
    state.runKmh = parsed.runKmh;
    state.engine = ENGINES[parsed.engine] ? parsed.engine : DEFAULT_ENGINE;
    if (state.points.length > 1) state.follow = state.points[state.points.length - 1].follow;
    setBaseLayer(LAYERS[parsed.layer] ? parsed.layer : DEFAULT_LAYER);
    setOverlays(parsed.overlays);
  }
  applyingHash = false;
  $('#title').value = state.title;
  syncUnits();
}

// A fragment we didn't write ourselves: someone pasted a different link into this tab, or went
// back or forward to another route.
window.addEventListener('hashchange', () => {
  if (location.hash.replace(/^#/, '') === lastHash) return;
  if (applyHash(location.hash)) fitRoute();
});

/* ---------- elevation ---------- */

let elev = { key: '', status: 'idle' }; // status: idle | loading | ready | error
let elevTimer = 0;
let elevGen = 0;
let elevPromise = Promise.resolve();
const elevReady = () => elev.status === 'ready' && elev.key === geom.key;

function scheduleElevation({ force = false, delay = 350 } = {}) {
  // While segments are still being routed the line isn't final, so wait for them.
  const key = geom.key && routingBusy() ? 'routing' : geom.key;
  if (key === elev.key && !force) return;
  clearTimeout(elevTimer);
  elevTimer = 0;
  elevGen++; // anything still in flight is now stale
  if (!key) {
    elev = { key: '', status: 'idle' };
    return;
  }
  // Keep the previous samples so the chart can show them dimmed until the new ones arrive.
  elev = { ...elev, key, status: 'loading' };
  if (key !== 'routing') elevTimer = setTimeout(runElevation, delay);
}

function runElevation() {
  elevTimer = 0;
  const gen = elevGen;
  const key = elev.key;
  elevPromise = computeProfile(geom.line, geom.wpIndex)
    .then(
      (res) => {
        if (gen === elevGen) elev = { ...res, key, status: 'ready' };
      },
      (err) => {
        console.warn('Elevation unavailable:', err);
        if (gen === elevGen) elev = { key, status: 'error' };
      },
    )
    .then(() => {
      if (gen !== elevGen) return;
      renderStats();
      renderListMetrics();
      renderProfile();
      renderRouteColors();
      renderArrows();
    });
  return elevPromise;
}

/** Resolves once the route is routed and its elevation fetched (or either has failed). */
async function ensureElevation() {
  await waitForRouting();
  updateGeometry();
  scheduleElevation();
  if (elevTimer) {
    clearTimeout(elevTimer);
    return runElevation();
  }
  return elevPromise;
}

/* ---------- elevation profile panel ---------- */

const profileCanvas = $('#profile-canvas');
const profileBody = $('#profile-body');
let profileGeom = null;
let hoverD = null;

function themeColors() {
  const cs = getComputedStyle(document.documentElement);
  const v = (name) => cs.getPropertyValue(name).trim();
  return {
    line: v('--mt-text-accent'),
    fillTop: v('--mt-profile-top'),
    fillBottom: v('--mt-profile-bottom'),
    grid: v('--border'),
    text: v('--muted-foreground'),
    mark: v('--muted-foreground'),
    hover: v('--foreground'),
    bg: v('--background'),
  };
}

function renderProfile() {
  const w = profileBody.clientWidth;
  const h = profileBody.clientHeight;
  const dpr = window.devicePixelRatio || 1;
  if (profileCanvas.width !== Math.round(w * dpr) || profileCanvas.height !== Math.round(h * dpr)) {
    profileCanvas.width = Math.round(w * dpr);
    profileCanvas.height = Math.round(h * dpr);
  }
  const ctx = profileCanvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  profileGeom = null;

  const n = state.points.length;
  let message = '';
  if (n < 2) message = 'Add two or more waypoints to see the elevation profile.';
  else if (elev.status === 'error') message = 'Couldn’t load elevation data.';
  else if (!(elev.samples?.length > 1)) message = elevReady() ? 'The route has no length yet.' : 'Loading elevation…';
  else if (w && h) {
    profileGeom = drawProfile(ctx, {
      x: 0,
      y: 0,
      w,
      h,
      samples: elev.samples,
      marks: elev.marks,
      units: state.units,
      colors: themeColors(),
      hoverD: elevReady() ? hoverD : null,
      dim: !elevReady(),
      colorBy: routeColor || null,
    });
    if (!profileGeom && elevReady()) message = 'No elevation data for this area.';
  }
  $('#profile-msg').hidden = !message;
  $('#profile-msg-text').textContent = message;
  $('#profile-retry').hidden = elev.status !== 'error' || n < 2;
  // In full, and in short for narrow screens (the stylesheet shows one).
  const summary = $('#profile-summary');
  if (elevReady() && elev.min != null) {
    const u = UNITS[state.units];
    const lo = numberFormat(0).format(elev.min * u.elevPerM);
    summary.querySelector('.long').textContent = `Low ${formatElevation(elev.min, state.units)} · High ${formatElevation(elev.max, state.units)}`;
    summary.querySelector('.short').textContent = `${lo}–${formatElevation(elev.max, state.units)}`;
    summary.hidden = false;
  } else summary.hidden = true;
}

function setHover(d) {
  if (!elevReady() || !(elev.samples.length > 1)) return;
  hoverD = clamp(d, 0, elev.cum[elev.cum.length - 1]);
  const p = pointAtDistance(elev.points, elev.cum, hoverD);
  const e = elevationAt(elev.samples, hoverD);
  hoverMarker.setStyle({ fillColor: routeColorAt(hoverD) });
  hoverMarker.setLatLng([p.lat, p.lng]);
  if (!map.hasLayer(hoverMarker)) hoverMarker.addTo(map);
  renderProfile();
  const tip = $('#profile-tip');
  const g = gradeAt(elev.samples, hoverD);
  tip.textContent = [
    formatDistance(hoverD, state.units, { auto: false }),
    e != null ? formatElevation(e, state.units) : null,
    g != null ? `${g >= 0 ? '+' : '−'}${Math.abs(g * 100).toFixed(1)}%` : null,
    formatDuration(timeAt(currentTimeline(), hoverD)),
  ]
    .filter(Boolean)
    .join(' · ');
  tip.hidden = !profileGeom;
  if (profileGeom) {
    const x = profileGeom.dToX(hoverD);
    tip.style.left = `${clamp(x - tip.offsetWidth / 2, 4, profileBody.clientWidth - tip.offsetWidth - 4)}px`;
  }
}

function clearHover() {
  if (hoverD == null) return;
  hoverD = null;
  hoverMarker.remove();
  $('#profile-tip').hidden = true;
  renderProfile();
}

profileCanvas.addEventListener('pointermove', (e) => {
  if (profileGeom) setHover(profileGeom.xToD(e.offsetX));
});
profileCanvas.addEventListener('pointerdown', (e) => {
  if (profileGeom) setHover(profileGeom.xToD(e.offsetX));
});
profileCanvas.addEventListener('pointerleave', clearHover);
profileCanvas.addEventListener('click', (e) => {
  if (!profileGeom || !elevReady()) return;
  const p = pointAtDistance(elev.points, elev.cum, profileGeom.xToD(e.offsetX));
  map.panTo([p.lat, p.lng]);
});
$('#profile-retry').addEventListener('click', () => {
  scheduleElevation({ force: true, delay: 0 });
  renderStats();
  renderProfile();
});

function setProfileOpen(open) {
  $('#profile').classList.toggle('collapsed', !open);
  $('#profile-toggle').setAttribute('aria-expanded', String(open));
  prefs.set('profileOpen', open);
}
$('#profile-toggle').addEventListener('click', () => setProfileOpen($('#profile').classList.contains('collapsed')));

// The Display menu. Basecoat's dropdown opens it and ticks items; the state lives here, and the
// two colorings are exclusive: choosing one turns the other off.
const displayMenu = $('#display-menu');
function syncDisplayMenu() {
  for (const item of displayMenu.querySelectorAll('[data-display]')) {
    const k = item.dataset.display;
    item.setAttribute('aria-checked', String(k === 'arrows' ? showArrows : routeColor === k));
  }
  $('#display-trigger').dataset.color = routeColor;
}
displayMenu.addEventListener('click', (e) => {
  const item = e.target.closest('[data-display]');
  if (!item) return;
  const k = item.dataset.display;
  if (k === 'arrows') {
    showArrows = !showArrows;
    prefs.set('arrows', showArrows);
  } else {
    routeColor = routeColor === k ? '' : k;
    prefs.set('routeColor', routeColor);
  }
  syncDisplayMenu();
  renderRouteColors();
  renderArrows();
  renderProfile();
});
syncDisplayMenu();

new ResizeObserver(() => map.invalidateSize({ debounceMoveend: true })).observe($('#map'));
new ResizeObserver(() => renderProfile()).observe(profileBody);

/* ---------- toolbar, units, title ---------- */

function updateButtons() {
  const n = state.points.length;
  const closed = n >= 2 && haversine(state.points[0], state.points[n - 1]) < 1;
  $('#undo').disabled = undoIndex <= 0;
  $('#redo').disabled = undoIndex >= undoStack.length - 1;
  $('#reverse').disabled = n < 2;
  $('#loop').disabled = n < 2 || closed;
  $('#outback').disabled = n < 2;
  $('#fit').disabled = n < 1;
  $('#clear').disabled = n < 1;
  for (const id of ['#copy-link', '#export-image', '#show-qr', '#export-gpx']) $(id).disabled = n < 1;
}

$('#undo').addEventListener('click', undo);
$('#redo').addEventListener('click', redo);
$('#fit').addEventListener('click', () => fitRoute());
$('#reverse').addEventListener('click', () => {
  // Each point carries the kind of the segment arriving at it, so the kinds shift by one.
  const old = state.points;
  const n = old.length;
  state.points = old.map((_, j) => {
    const { follow, auto, detour } = j > 0 ? old[n - j] : { follow: false, auto: true };
    return { ...old[n - 1 - j], follow, auto, detour };
  });
  commit();
});
$('#loop').addEventListener('click', () => {
  const [start] = state.points;
  state.points.push(makePoint(start.lat, start.lng));
  commit();
});
$('#outback').addEventListener('click', () => {
  // The way back retraces each segment, straight or along paths as it was on the way out.
  const pts = state.points;
  const back = [];
  for (let i = pts.length - 2; i >= 0; i--) back.push(makePoint(pts[i].lat, pts[i].lng, '', pts[i + 1].follow, pts[i + 1].auto));
  pts.push(...back);
  commit();
});
$('#clear').addEventListener('click', async () => {
  const n = state.points.length;
  const ok = await confirmAction({
    title: `Clear all ${numberFormat(0).format(n)} waypoint${n === 1 ? '' : 's'}?`,
    text: currentId ? `They’re removed from ${state.title ? `“${state.title}”` : 'this route'} in My routes too. Undo brings them back.` : 'Undo brings them back.',
    ok: 'Clear',
  });
  if (!ok) return;
  state.points = [];
  state.selectedId = null;
  commit();
  toast('Route cleared', { action: { label: 'Undo', run: undo } });
});

// Basecoat button groups as segmented controls: the chosen button is primary, the others outline.
function press(selector, isOn) {
  for (const b of document.querySelectorAll(selector)) {
    const on = isOn(b);
    b.setAttribute('aria-pressed', String(on));
    if (on) b.removeAttribute('data-variant');
    else b.dataset.variant = 'outline';
  }
}

function syncUnits() {
  press('[data-units]', (b) => b.dataset.units === state.units);
  syncRunSpeed();
  if (scaleControl?.units === state.units) return;
  scaleControl?.remove();
  scaleControl = L.control.scale({
    position: 'bottomleft',
    metric: state.units === 'metric',
    imperial: state.units === 'imperial',
  });
  scaleControl.units = state.units;
  scaleControl.addTo(map);
}

for (const b of document.querySelectorAll('[data-units]')) {
  b.addEventListener('click', () => {
    state.units = b.dataset.units;
    if (!viewing) prefs.set('units', state.units); // viewing, just for this link
    syncUnits();
    renderStats();
    renderListMetrics();
    renderProfile();
    renderSummary();
    writeHash();
  });
}

function syncRouteControls() {
  press('[data-mode]', (b) => b.dataset.mode === state.mode);
  press('[data-engine]', (b) => b.dataset.engine === state.engine);
  const legs = state.points.slice(1);
  const following = legs.filter((p) => p.follow).length;
  $('#follow-toggle').checked = state.follow;
  // Note the exceptions: segments switched on their own, or straightened as detours.
  const note = $('#follow-note');
  note.textContent = legs.length && following !== (state.follow ? legs.length : 0) ? `${following} of ${legs.length}` : '';
  if (note.textContent) note.insertAdjacentHTML('beforeend', '<span class="unit"> segments</span>'); // dropped on narrow phones
  $('#engine-switch').classList.toggle('is-off', !state.follow && following === 0);
  syncRunSpeed();
}

for (const b of document.querySelectorAll('[data-mode]')) {
  b.addEventListener('click', () => {
    state.mode = b.dataset.mode;
    prefs.set('mode', state.mode);
    reconsiderDetours();
    render(); // paths depend on the mode, so routed segments are routed again
  });
}
for (const b of document.querySelectorAll('[data-engine]')) {
  b.addEventListener('click', () => {
    state.engine = b.dataset.engine;
    prefs.set('engine', state.engine);
    reconsiderDetours();
    render();
  });
}
// The switch sets how new segments are drawn, and applies that to every existing one;
// each segment can then be changed on its own from the list.
$('#follow-toggle').addEventListener('change', (e) => {
  state.follow = e.target.checked;
  prefs.set('follow', state.follow);
  for (const p of state.points.slice(1)) {
    p.follow = state.follow;
    p.auto = true;
    delete p.detour;
  }
  commit();
});

/* ----- running speed ----- */

const MI = 1.609344;
const runInput = $('#run-speed');

function syncRunSpeed() {
  const field = $('#run-speed-field');
  field.hidden = state.mode !== 'run';
  if (field.hidden) return;
  const imperial = state.units === 'imperial';
  const shown = imperial ? state.runKmh / MI : state.runKmh;
  if (document.activeElement !== runInput) runInput.value = shown.toFixed(1);
  $('#run-speed-unit').textContent = imperial ? 'mph' : 'km/h';
  $('#run-pace').textContent = runPace();
}

// The running speed as a pace, such as "6:00 /km".
function runPace() {
  const imperial = state.units === 'imperial';
  const secs = Math.round(3600 / (imperial ? state.runKmh / MI : state.runKmh));
  return `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')} /${imperial ? 'mi' : 'km'}`;
}

runInput.addEventListener('input', () => {
  const v = Number(runInput.value);
  const kmh = state.units === 'imperial' ? v * MI : v;
  if (!(kmh >= 3 && kmh <= 40)) return; // keep the last good speed while typing
  state.runKmh = kmh;
  prefs.set('runKmh', kmh);
  syncRunSpeed();
  renderStats();
  writeHashSoon();
});
runInput.addEventListener('change', () => {
  syncRunSpeed();
  writeHash();
});

const titleEl = $('#title');
titleEl.addEventListener('input', () => {
  state.title = titleEl.value.trim();
  writeHashSoon();
});
titleEl.addEventListener('change', () => {
  pushHistory();
  writeHash();
});
titleEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === 'Escape') titleEl.blur();
});

/* ---------- map tools: drawing toggle, locate, search ---------- */

function setDrawing(on) {
  state.drawing = on;
  const b = $('#draw-toggle');
  b.setAttribute('aria-pressed', String(on));
  b.title = on ? 'Drawing is on: clicks add waypoints' : 'Drawing is off: the map only pans';
  b.setAttribute('aria-label', b.title);
  map.getContainer().classList.toggle('is-drawing', on);
}
$('#draw-toggle').addEventListener('click', () => setDrawing(!state.drawing));

$('#locate').addEventListener('click', () => {
  if (!navigator.geolocation) return toast('Location isn’t available in this browser.');
  navigator.geolocation.getCurrentPosition(
    (pos) => map.setView([pos.coords.latitude, pos.coords.longitude], Math.max(map.getZoom(), 14)),
    () => toast('Couldn’t get your location.'),
    { enableHighAccuracy: true, timeout: 10000 },
  );
});

function setupSearch(el) {
  const form = el.querySelector('form');
  const input = el.querySelector('input');
  const results = el.querySelector('.mt-search-results');
  hideSearchResults = () => (results.hidden = true);
  const message = (text) => {
    const li = document.createElement('li');
    li.className = 'mt-search-note';
    li.textContent = text;
    results.replaceChildren(li);
    results.hidden = false;
  };

  L.DomEvent.on(input, 'keydown', (e) => {
    L.DomEvent.stopPropagation(e);
    if (e.key === 'Escape') hideSearchResults();
  });
  input.addEventListener('search', () => !input.value && hideSearchResults());

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const q = input.value.trim();
    if (!q) return;
    const coords = q.match(/^\s*(-?\d+(?:\.\d+)?)\s*[,\s]\s*(-?\d+(?:\.\d+)?)\s*$/);
    if (coords && Math.abs(+coords[1]) <= 90 && Math.abs(+coords[2]) <= 180) {
      hideSearchResults();
      map.setView([+coords[1], +coords[2]], Math.max(map.getZoom(), 15));
      return;
    }
    message('Searching…');
    try {
      // Nominatim's policy: one request per user action (no type-ahead), which this is, and one a
      // second from all users together, which the proxy keeps to (upstream.js).
      const res = await upstream('nominatim', `/search?format=jsonv2&limit=6&accept-language=${encodeURIComponent(navigator.language || 'en')}&q=${encodeURIComponent(q.slice(0, 200))}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const places = await res.json();
      if (!places.length) return message('No places found.');
      results.replaceChildren(
        ...places.map((place) => {
          const li = document.createElement('li');
          const b = document.createElement('button');
          b.type = 'button';
          const [name, ...rest] = place.display_name.split(', ');
          b.innerHTML = '<strong></strong><span></span>';
          b.firstChild.textContent = name;
          b.lastChild.textContent = rest.join(', ');
          b.addEventListener('click', () => {
            const [s, n, w, e2] = place.boundingbox.map(Number);
            prefs.set('lastPlace', { name: place.name || name, bbox: [s, n, w, e2] }); // to suggest route names
            map.fitBounds([[s, w], [n, e2]], { maxZoom: 16 });
            hideSearchResults();
          });
          li.append(b);
          return li;
        }),
      );
      results.hidden = false;
    } catch (err) {
      if (err instanceof BusyError) return message('Search is busy. Try again in a moment.');
      console.warn(err);
      message('Search isn’t available right now.');
    }
  });
}

/* ---------- sharing and export ---------- */

function fileSlug() {
  const slug = (state.title || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/[\s_-]+/g, '-')
    .slice(0, 60);
  return slug || 'maptracer-route';
}

function download(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

// What Copy link, the QR codes and GPX files share: the route on its view-only page (see view mode).
function shareLink() {
  writeHash();
  return viewLink(shareToMain() ? `${MAIN_ORIGIN}/` : location.href, buildHash(state));
}

$('#copy-link').addEventListener('click', async () => {
  const link = shareLink();
  try {
    await navigator.clipboard.writeText(link);
    toast('Link copied', { description: 'It opens a view of this route, with a button to edit a copy.' });
  } catch {
    window.prompt('Copy this link:', link);
  }
});

$('#export-gpx').addEventListener('click', async () => {
  const link = shareLink();
  await ensureElevation();
  const ready = elevReady();
  const gpx = routeToGpx({
    title: state.title,
    line: geom.line,
    lineElevations: ready ? geom.cum.map((d) => elevationAt(elev.samples, d)) : null,
    points: state.points,
    elevations: ready ? elev.wp : null,
    type: MODES[state.mode].gpx,
    link,
  });
  download(new Blob([gpx], { type: 'application/gpx+xml' }), `${fileSlug()}.gpx`);
});

const exportDialog = $('#export-dialog');
const exportCanvas = $('#export-canvas');
let exportToken = 0;

function exportOptions() {
  return {
    size: exportDialog.querySelector('input[name="exp-size"]:checked')?.value || 'landscape',
    framing: exportDialog.querySelector('input[name="exp-frame"]:checked')?.value || 'close',
    stats: $('#exp-stats').checked,
    profile: $('#exp-profile').checked,
    numbers: $('#exp-numbers').checked,
    soften: $('#exp-soften').checked,
    tiles: exportDialog.querySelector('input[name="exp-tiles"]:checked')?.value || 'light',
    text: exportDialog.querySelector('input[name="exp-text"]:checked')?.value || 'normal',
    color: exportDialog.querySelector('input[name="exp-color"]:checked')?.value || '',
    arrows: $('#exp-arrows').checked,
    qr: $('#exp-qr').checked,
  };
}

function setExportBusy(busy) {
  $('#export-busy').hidden = !busy;
  $('#export-download').disabled = busy;
  $('#export-copy').disabled = busy;
}

async function renderExport() {
  const token = ++exportToken;
  const options = exportOptions();
  prefs.set('export', options);
  setExportBusy(true);
  if (options.stats || options.profile || options.color === 'elevation') await ensureElevation();
  else await waitForRouting();
  if (token !== exportToken) return;
  updateGeometry();
  const canvas = document.createElement('canvas');
  try {
    await renderRouteImage(canvas, {
      line: geom.line,
      points: state.points,
      distance: geom.total,
      seconds: movingTime(),
      activity: MODES[state.mode].activity,
      credits: followsAny() ? [ENGINES[state.engine].credit] : [],
      title: state.title,
      units: state.units,
      layer: state.layer,
      overlays: state.overlays,
      elevation: elevReady() ? elev : null,
      link: shareLink(),
      stops: geom.wpIndex,
      options,
    });
  } catch (err) {
    console.error(err);
    if (token === exportToken) toast('Couldn’t render the image.');
    return;
  }
  if (token !== exportToken) return;
  exportCanvas.width = canvas.width;
  exportCanvas.height = canvas.height;
  exportCanvas.getContext('2d').drawImage(canvas, 0, 0);
  setExportBusy(false);
}

const savedExport = prefs.get('export');
if (savedExport) {
  const radio = exportDialog.querySelector(`input[name="exp-size"][value="${savedExport.size}"]`);
  if (radio && EXPORT_SIZES[savedExport.size]) radio.checked = true;
  const frame = exportDialog.querySelector(`input[name="exp-frame"][value="${savedExport.framing}"]`);
  if (frame && FRAMINGS[savedExport.framing]) frame.checked = true;
  for (const k of ['tiles', 'text']) {
    const radio = exportDialog.querySelector(`input[name="exp-${k}"][value="${savedExport[k]}"]`);
    if (radio) radio.checked = true;
  }
  for (const k of ['stats', 'profile', 'numbers', 'soften', 'qr']) if (k in savedExport) $(`#exp-${k}`).checked = !!savedExport[k];
}
if (!('ClipboardItem' in window)) $('#export-copy').hidden = true;

$('#export-image').addEventListener('click', () => {
  $('#exp-layer').textContent = [LAYERS[state.layer].name, ...state.overlays.map((k) => OVERLAYS[k].name)].join(' + ');
  // Route color and arrows as the map shows them; changeable for this image.
  exportDialog.querySelector(`input[name="exp-color"][value="${routeColor}"]`).checked = true;
  $('#exp-arrows').checked = showArrows;
  exportDialog.showModal();
  renderExport();
});
exportDialog.addEventListener('change', renderExport);
exportDialog.addEventListener('close', () => exportToken++);

$('#export-download').addEventListener('click', () => {
  try {
    exportCanvas.toBlob((blob) => (blob ? download(blob, `${fileSlug()}.png`) : toast('Couldn’t create the image.')), 'image/png');
  } catch (err) {
    console.error(err);
    toast('Couldn’t create the image.');
  }
});
$('#export-copy').addEventListener('click', async () => {
  try {
    // Safari needs the ClipboardItem created synchronously, with the blob as a promise.
    const blob = new Promise((resolve, reject) =>
      exportCanvas.toBlob((b) => (b ? resolve(b) : reject(new Error('toBlob failed'))), 'image/png'),
    );
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    toast('Image copied.');
  } catch (err) {
    console.warn(err);
    toast('Copying images isn’t supported here. Use Download instead.');
  }
});

/* ---------- QR code ---------- */

const qrDialog = $('#qr-dialog');
const qrCanvas = $('#qr-canvas');
let qrCode = null;

// Whole device pixels per module, as close to `cssSide` as that allows, so the code stays crisp.
function renderQrPreview() {
  const dpr = window.devicePixelRatio || 1;
  const cssSide = Math.min(320, window.innerWidth - 96);
  const cells = qrCode.size + 8;
  const module = Math.max(1, Math.floor((cssSide * dpr) / cells));
  qrCanvas.width = qrCanvas.height = module * cells;
  qrCanvas.style.width = qrCanvas.style.height = `${(module * cells) / dpr}px`;
  drawQr(qrCanvas.getContext('2d'), qrCode, 0, 0, module * cells);
}

function qrBlob() {
  const cells = qrCode.size + 8;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 12 * cells;
  drawQr(canvas.getContext('2d'), qrCode, 0, 0, 12 * cells);
  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('toBlob failed'))), 'image/png'));
}

$('#show-qr').addEventListener('click', () => {
  const link = shareLink();
  qrCode = makeQr(link);
  if (!qrCode) {
    toast('This route’s link is too long for a QR code.', { description: 'Copy the link or export a GPX file instead.' });
    return;
  }
  $('#qr-route').textContent = state.title || 'Untitled route';
  const dense = qrCode.size > 77;
  $('#qr-note').textContent = dense
    ? `The link is long (${numberFormat(0).format(link.length)} characters), so the code is dense: hold the phone close, or share the link itself.`
    : '';
  $('#qr-note').hidden = !dense;
  qrDialog.showModal();
  renderQrPreview();
});

$('#qr-download').addEventListener('click', async () => {
  try {
    download(await qrBlob(), `${fileSlug()}-qr.png`);
  } catch (err) {
    console.error(err);
    toast('Couldn’t create the image.');
  }
});
$('#qr-copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': qrBlob() })]);
    toast('QR code copied.');
  } catch (err) {
    console.warn(err);
    toast('Copying images isn’t supported here. Use Download instead.');
  }
});
if (!('ClipboardItem' in window)) $('#qr-copy').hidden = true;

/* ---------- settings: your own Overpass keys ---------- */

// Keys are kept only in this browser (never in the shareable link) and sent only to their own
// server, inside the request URL, as that server expects.
const KEYED = ['nextgis', 'fairwaymapper'];
const keyStore = () => ({ nextgis: '', fairwaymapper: '', ...(prefs.get('overpassKeys') || {}) });
setOverpassKeys(keyStore());

function renderQuota() {
  const q = quotaStatus('fairwaymapper');
  $('#quota-fairwaymapper').textContent = `${numberFormat(0).format(q.used)} of ${numberFormat(0).format(q.limit)} used this month in this browser.`;
}

for (const id of KEYED) {
  const input = $(`#key-${id}`);
  const status = $(`#key-${id}-status`);
  input.value = keyStore()[id];
  input.addEventListener('input', () => {
    const ok = keyLooksValid(input.value);
    status.className = 'key-status' + (ok ? '' : ' bad');
    status.textContent = ok ? '' : 'Paste just the key, or the full https:// address your account page shows.';
    if (!ok) return;
    const stored = { ...keyStore(), [id]: input.value.trim() };
    prefs.set('overpassKeys', stored);
    setOverpassKeys(stored);
  });
  $(`#test-${id}`).addEventListener('click', async () => {
    status.className = 'key-status';
    status.textContent = 'Testing…';
    const result = await testOverpassServer(id);
    status.className = 'key-status ' + (result.ok ? 'good' : 'bad');
    status.textContent = result.ok ? 'Works from this page.' : result.error;
    renderQuota();
  });
}

const detourSelect = $('#detour-limit');
detourSelect.value = String(detourLimit());
detourSelect.addEventListener('change', () => {
  prefs.set('detourLimit', Number(detourSelect.value));
  reconsiderDetours();
  render();
});

$('#settings-btn').addEventListener('click', () => {
  renderQuota();
  $('#settings-dialog').showModal();
});
$('#clear-osm-cache').addEventListener('click', async () => {
  try {
    await caches.delete('maptracer-osm-v1');
    toast('Downloaded map data cleared.');
  } catch {
    toast('Nothing to clear.');
  }
});

/* ---------- installable app ---------- */

let installPrompt = null;
addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault(); // offer it from our own button instead of the browser's banner
  installPrompt = e;
  $('#install-btn').hidden = false;
});
addEventListener('appinstalled', () => {
  installPrompt = null;
  $('#install-btn').hidden = true;
});
$('#install-btn').addEventListener('click', async () => {
  if (!installPrompt) return;
  installPrompt.prompt();
  await installPrompt.userChoice;
  installPrompt = null;
  $('#install-btn').hidden = true;
});

if ('serviceWorker' in navigator) {
  const register = () => navigator.serviceWorker.register('./sw.js').catch((err) => console.warn('Offline support unavailable:', err));
  if (document.readyState === 'complete') register();
  else addEventListener('load', register);
}

/* ---------- opening GPX files ---------- */

const MAX_GPX_BYTES = 50 * 1024 * 1024;

// Replaces the route with the one in a GPX file, as one undoable step.
async function openGpx(file) {
  if (!file) return;
  if (file.size > MAX_GPX_BYTES) return toast('That file is too large to open', { category: 'error' });
  let gpx;
  try {
    gpx = parseGpx(await file.text());
  } catch (err) {
    return toast(`Couldn’t open ${file.name}`, { description: err.message, category: 'error' });
  }
  if (viewing) startEditing({ quiet: true });
  // A file opens as a new route, after the one open is saved or let go.
  if (viewing) startEditing({ quiet: true });
  else if (!(await leaveRoute())) return;
  $('#routes-dialog').close();
  history.pushState({ routeId: null }, '', `${location.pathname}${location.search}`);
  openSidebar(false);

  // A file MapTracer exported links back to the route it came from: reopen that exactly,
  // with the segments that follow paths, the names and the settings.
  if (/^MapTracer/.test(gpx.creator) && gpx.link.includes('#')) {
    let parsed = null;
    try {
      parsed = parseHash(gpx.link.slice(gpx.link.indexOf('#')));
    } catch {
      /* fall back to reading the track */
    }
    if (parsed?.points.length) {
      applyParsed(parsed);
      openedRoute();
      return toast(`Opened ${state.title || file.name}`, { description: 'Restored from the MapTracer link saved in the file.' });
    }
  }

  const { points, tolerance } = prepareImport(gpx);
  state.points = points.map((p) => makePoint(p.lat, p.lng, p.name, false, false));
  state.title = gpx.title;
  state.selectedId = null;
  $('#title').value = state.title;
  if (gpx.mode && gpx.mode !== state.mode) {
    state.mode = gpx.mode;
    prefs.set('mode', state.mode);
  }
  openedRoute();
  const n = numberFormat(0).format;
  let description =
    gpx.kind === 'track'
      ? tolerance && points.length < gpx.points.length
        ? `${n(gpx.points.length)} track points became ${n(points.length)} waypoints, within ${formatDistance(tolerance, state.units)} of the original line.`
        : `${n(points.length)} track points.`
      : gpx.kind === 'route'
        ? `${n(points.length)} route points.`
        : `The file has no track or route, so its ${n(points.length)} waypoints were joined in order.`;
  if (gpx.kind !== 'waypoints') description += ' Segments are straight; switch any of them to follow paths.';
  const extra = gpx.tracks + gpx.routes - 1;
  if (extra > 0) description += ` The file has ${extra} more track${extra === 1 ? '' : 's'} or route${extra === 1 ? '' : 's'}; this is the first.`;
  toast(`Opened ${state.title || file.name}`, { description, duration: 8000 });
}

const gpxInput = $('#gpx-file');
for (const b of document.querySelectorAll('[data-open-gpx]')) b.addEventListener('click', () => gpxInput.click());
gpxInput.addEventListener('change', () => {
  openGpx(gpxInput.files[0]);
  gpxInput.value = ''; // so choosing the same file again still opens it
});

// Drop a .gpx anywhere on the page.
let dragDepth = 0;
const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
addEventListener('dragenter', (e) => {
  if (!hasFiles(e)) return;
  dragDepth++;
  $('#drop-hint').hidden = false;
});
addEventListener('dragleave', (e) => {
  if (hasFiles(e) && --dragDepth <= 0) {
    dragDepth = 0;
    $('#drop-hint').hidden = true;
  }
});
addEventListener('dragover', (e) => {
  if (hasFiles(e)) e.preventDefault();
});
addEventListener('drop', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  $('#drop-hint').hidden = true;
  const file = [...e.dataTransfer.files].find((f) => /\.gpx$/i.test(f.name) || /gpx/.test(f.type)) || e.dataTransfer.files[0];
  openGpx(file);
});

// Installed as an app, MapTracer can be chosen to open .gpx files (see file_handlers in the manifest).
if ('launchQueue' in window) {
  window.launchQueue.setConsumer(async (params) => {
    const [handle] = params.files || [];
    if (handle) openGpx(await handle.getFile());
  });
}

/* ---------- dialogs, drawer, toast, keyboard ---------- */

for (const dialog of document.querySelectorAll('dialog')) {
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog || e.target.closest('[data-close]')) dialog.close();
  });
}
$('#help-btn').addEventListener('click', () => {
  $('#help-dialog').showModal();
  showVersion();
});

// Help's last line: the commit this copy was deployed from, which the host writes into
// version.json as it deploys (tools/stamp.mjs). Run locally there's none, and the line stays hidden.
let version = null;
async function showVersion() {
  version ??= fetch('version.json', { cache: 'no-cache' })
    .then((res) => (res.ok ? res.json() : null))
    .catch(() => null);
  const info = await version;
  if (!/^[0-9a-f]{40}$/.test(info?.commit ?? '')) {
    version = null; // try again next time, say once back online
    return;
  }
  const link = $('#build-commit');
  link.textContent = info.commit.slice(0, 7);
  link.href = `https://github.com/thinkaliker/MapTracer/commit/${info.commit}`;
  const t = Date.parse(info.date);
  $('#build-date').textContent = Number.isFinite(t) ? `, ${whenText(t)}` : '';
  $('#build-info').hidden = false;
}

function openSidebar(open) {
  $('#sidebar').classList.toggle('open', open);
  $('#scrim').hidden = !open;
}
$('#sidebar-close').addEventListener('click', () => openSidebar(false));
$('#scrim').addEventListener('click', () => openSidebar(false));
matchMedia('(max-width: 820px)').addEventListener('change', () => openSidebar(false));

// Notifications through Basecoat's toaster. `action` is { label, run }.
function toast(title, { description, action, category = 'info', duration } = {}) {
  const toaster = $('#toaster');
  if (typeof toaster.toast !== 'function') window.basecoat?.initAll?.();
  if (typeof toaster.toast !== 'function') return console.info(title, description || '');
  const el = toaster.toast({
    title,
    description,
    category,
    duration: duration ?? (action ? 6000 : 3000),
    action: action && { label: action.label },
  });
  if (action) el.querySelector('[data-toast-action]')?.addEventListener('click', action.run);
}

document.addEventListener('keydown', (e) => {
  if (viewing || e.target.closest?.('input, textarea, select, [contenteditable="true"]') || document.querySelector('dialog[open]')) return;
  const mod = e.ctrlKey || e.metaKey;
  const key = e.key.toLowerCase();
  if (mod && key === 'z') {
    e.preventDefault();
    if (e.shiftKey) redo();
    else undo();
  } else if (mod && key === 'y') {
    e.preventDefault();
    redo();
  } else if ((e.key === 'Delete' || e.key === 'Backspace') && state.selectedId != null) {
    e.preventDefault();
    removePoint(state.selectedId);
  } else if (e.key === 'Escape') {
    select(null);
  }
});

matchMedia('(prefers-color-scheme: dark)').addEventListener('change', (e) => {
  document.documentElement.classList.toggle('dark', e.matches);
  renderProfile();
});

/* ---------- My routes: routes saved in this browser ---------- */

// A saved route keeps up with every change. One that isn't saved yet saves itself once it has a
// name and a waypoint and has changed since it was opened (a route only looked at isn't saved);
// otherwise it's saved when it's left, if the person chooses (see leaveRoute).
function autosave(h) {
  if (currentId && !library.get(currentId)) currentId = null; // deleted, maybe in another tab
  if (currentId) {
    if (library.get(currentId).hash !== h && !library.update(currentId, savedFields(h))) storageFailed();
  } else if (state.title && state.points.length && h !== openedHash) {
    saveRoute(h);
  }
}

const savedFields = (h) => ({
  title: state.title,
  hash: h,
  mode: state.mode,
  distance: geom.total,
  count: state.points.length,
  updated: Date.now(),
});

function saveRoute(h = buildHash(state)) {
  const entry = library.add(savedFields(h));
  if (!entry) return storageFailed();
  currentId = entry.id;
  setHistoryRoute(currentId);
}

let storageWarned = false;
function storageFailed() {
  if (storageWarned) return;
  storageWarned = true;
  toast('Couldn’t save this route', {
    description: 'This browser’s storage is full or turned off. Its link still holds the whole route.',
    category: 'error',
  });
}

// Which saved route this history entry is, kept with the entry (not in the link, which is shared).
function setHistoryRoute(id) {
  history.replaceState({ ...history.state, routeId: id }, '');
}

// The saved route a loaded route is: the one its history entry was opened as, or else one with
// exactly the same link.
function attachSaved(routeId) {
  const h = buildHash(state);
  openedHash = h;
  currentId = (routeId && library.get(routeId) ? routeId : h && library.findByHash(h)?.id) || null;
  setHistoryRoute(currentId);
}

// After a route is opened from a file: a new route (unless it matches a saved one), with fresh undo.
function openedRoute() {
  attachSaved(null);
  resetHistory();
  render();
  fitRoute();
}

// Names to suggest for the route open, from its paths' data and the last place searched for.
function nameSuggestions() {
  const names = { streets: {}, cities: {} };
  for (let i = 1; i < state.points.length; i++) {
    const leg = legOf(i);
    if (leg.kind !== 'path' || !leg.names) continue;
    for (const k of ['streets', 'cities']) {
      for (const [name, m] of Object.entries(leg.names[k] || {})) names[k][name] = (names[k][name] || 0) + m;
    }
  }
  return suggestNames({ mode: state.mode, points: state.points, total: geom.total, names, place: prefs.get('lastPlace') });
}

// Answers from a dialog whose buttons carry data-answer: resolves with that answer, or 'cancel'
// if it's closed another way (Escape, or a click outside it).
function answer(dialog) {
  return new Promise((resolve) => {
    const onClick = (e) => {
      const b = e.target.closest('[data-answer]');
      if (b) dialog.close(b.dataset.answer);
    };
    dialog.returnValue = 'cancel';
    dialog.addEventListener('click', onClick);
    dialog.addEventListener(
      'close',
      () => {
        dialog.removeEventListener('click', onClick);
        resolve(dialog.returnValue || 'cancel');
      },
      { once: true },
    );
    dialog.showModal();
  });
}

/** Asks to confirm something that can't be taken back lightly. Resolves true to go ahead. */
async function confirmAction({ title, text, ok }) {
  $('#confirm-heading').textContent = title;
  $('#confirm-text').textContent = text;
  $('#confirm-ok').textContent = ok;
  return (await answer($('#confirm-dialog'))) === 'ok';
}

/**
 * Before the route that's open gives way to another: an unsaved one with waypoints asks whether
 * to save it, under its own name or a suggested one. Resolves false if the person cancels.
 */
async function leaveRoute() {
  if (hashTimer) writeHash(); // a name still being typed
  if (viewing || currentId || !state.points.length) return true;
  const suggested = nameSuggestions();
  const input = $('#save-name');
  input.value = state.title || suggested[0];
  const chips = $('#save-chips');
  chips.replaceChildren(
    ...suggested.map((name) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn';
      b.dataset.variant = 'outline';
      b.dataset.size = 'xs';
      b.textContent = name;
      b.addEventListener('click', () => {
        input.value = name;
        input.focus();
      });
      return b;
    }),
  );
  chips.hidden = suggested.length < 2 && !state.title;
  const dialog = $('#save-dialog');
  const onKey = (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      dialog.close('save');
    }
  };
  input.addEventListener('keydown', onKey);
  const choice = await answer(dialog);
  input.removeEventListener('keydown', onKey);
  if (choice === 'cancel') return false;
  if (choice === 'save') {
    let name = input.value.trim() || suggested[0];
    // A suggested name taken by another saved route gets a number; one typed in stays as typed.
    if (suggested.includes(name)) name = uniqueName(name, library.list().map((r) => r.title));
    state.title = name;
    $('#title').value = name;
    saveRoute();
    writeHash();
    toast(`Saved “${name}”`, { description: 'It’s in My routes.' });
  }
  return true;
}

// A new, empty route with this browser's own settings, as a new history entry (Back returns).
async function newRoute({ ask = true } = {}) {
  if (ask && !(await leaveRoute())) return;
  $('#routes-dialog').close();
  history.pushState({ routeId: null }, '', `${location.pathname}${location.search}`);
  Object.assign(state, preferredSettings());
  syncUnits();
  applyHash('', null);
}
$('#new-route').addEventListener('click', () => newRoute());
$('#routes-new').addEventListener('click', () => newRoute());

async function openSaved(id) {
  if (id === currentId) return $('#routes-dialog').close();
  if (!(await leaveRoute())) return;
  const r = library.get(id);
  if (!r) return renderRoutesList();
  $('#routes-dialog').close();
  history.pushState({ routeId: id }, '', `${location.pathname}${location.search}#${r.hash}`);
  if (applyHash(`#${r.hash}`, id)) fitRoute();
  openSidebar(false);
}

// "3 min. ago", "2 days ago", or the date for older.
function whenText(t) {
  const s = (Date.now() - t) / 1000;
  const rel = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto', style: 'short' });
  if (s < 60) return 'just now';
  if (s < 3600) return rel.format(-Math.round(s / 60), 'minute');
  if (s < 86400) return rel.format(-Math.round(s / 3600), 'hour');
  if (s < 7 * 86400) return rel.format(-Math.round(s / 86400), 'day');
  const d = new Date(t);
  const year = d.getFullYear() !== new Date().getFullYear() ? 'numeric' : undefined;
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year });
}

// The route's shape from its waypoints, for the list: an SVG polyline fitted to a w × h box.
function shapeOf(hash, w = 44, h = 32, pad = 4) {
  let pts;
  try {
    pts = parseHash(`#${hash}`)?.points;
  } catch {
    return '';
  }
  if (!pts?.length) return '';
  const k = Math.cos((pts[0].lat * Math.PI) / 180);
  const xs = pts.map((p) => p.lng * k);
  const ys = pts.map((p) => -p.lat);
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const scale = Math.min((w - 2 * pad) / (x1 - x0 || 1), (h - 2 * pad) / (y1 - y0 || 1));
  const ox = (w - (x1 - x0) * scale) / 2;
  const oy = (h - (y1 - y0) * scale) / 2;
  const at = xs.map((x, i) => `${(ox + (x - x0) * scale).toFixed(1)},${(oy + (ys[i] - y0) * scale).toFixed(1)}`);
  return `<svg class="saved-shape" viewBox="0 0 ${w} ${h}" aria-hidden="true"><polyline points="${at.join(' ')}"/><circle cx="${at[0].split(',')[0]}" cy="${at[0].split(',')[1]}" r="2.2"/></svg>`;
}

const routesList = $('#routes-list');
const routesSearch = $('#routes-search');

function renderRoutesList() {
  const all = library.list();
  routesSearch.hidden = all.length < 8;
  const q = routesSearch.hidden ? '' : routesSearch.value.trim().toLowerCase();
  const shown = q ? all.filter((r) => (r.title || '').toLowerCase().includes(q)) : all;
  $('#routes-empty').hidden = all.length > 0;
  $('#routes-export').disabled = !all.length;
  routesList.replaceChildren(
    ...shown.map((r) => {
      const li = document.createElement('li');
      li.className = 'saved-route' + (r.id === currentId ? ' is-open' : '');
      li.dataset.id = r.id;
      const title = r.title || 'Untitled route';
      li.innerHTML = `
        <button type="button" class="saved-open">${shapeOf(r.hash)}<span class="saved-text"><span class="saved-title"></span><span class="saved-meta"></span></span></button>
        ${r.id === currentId ? '<span class="badge" data-variant="secondary">Open</span>' : ''}
        <button type="button" class="btn" data-variant="ghost" data-size="icon-sm" data-action="duplicate">${ICONS.copy}</button>
        <button type="button" class="btn" data-variant="ghost" data-size="icon-sm" data-action="delete">${ICONS.trash}</button>`;
      li.querySelector('.saved-title').textContent = title;
      const meta = [r.count ? formatDistance(r.distance || 0, state.units) : 'No waypoints', MODES[r.mode]?.label, whenText(r.updated)];
      li.querySelector('.saved-meta').textContent = meta.filter(Boolean).join(' · ');
      for (const [action, label] of [['duplicate', 'Duplicate'], ['delete', 'Delete']]) {
        const b = li.querySelector(`[data-action="${action}"]`);
        b.title = label;
        b.setAttribute('aria-label', `${label} ${title}`);
      }
      return li;
    }),
  );
  if (q && !shown.length) {
    const li = document.createElement('li');
    li.className = 'saved-none';
    li.textContent = 'No saved routes match.';
    routesList.append(li);
  }
}

routesList.addEventListener('click', async (e) => {
  const li = e.target.closest('.saved-route');
  if (!li) return;
  const r = library.get(li.dataset.id);
  if (!r) return renderRoutesList();
  const action = e.target.closest('[data-action]')?.dataset.action;
  if (action === 'duplicate') {
    const title = uniqueName(`${r.title || 'Untitled route'} copy`, library.list().map((x) => x.title));
    const { id: _id, ...fields } = r;
    if (!library.add({ ...fields, title, hash: retitleHash(r.hash, title), created: Date.now(), updated: Date.now() })) storageFailed();
    renderRoutesList();
  } else if (action === 'delete') {
    const ok = await confirmAction({
      title: `Delete “${r.title || 'Untitled route'}”?`,
      text: r.id === currentId ? 'It’s removed from My routes, and a new route starts.' : 'It’s removed from My routes in this browser.',
      ok: 'Delete',
    });
    if (!ok) return;
    library.remove(r.id);
    if (r.id === currentId) {
      currentId = null;
      newRoute({ ask: false });
    }
    renderRoutesList();
  } else if (e.target.closest('.saved-open')) {
    openSaved(r.id);
  }
});
routesSearch.addEventListener('input', renderRoutesList);

$('#routes-btn').addEventListener('click', () => {
  if (hashTimer) writeHash();
  routesSearch.value = '';
  renderRoutesList();
  $('#routes-dialog').showModal();
});
// Saved from another tab.
addEventListener('storage', (e) => {
  if (e.key === library.KEY && $('#routes-dialog').open) renderRoutesList();
});

$('#routes-export').addEventListener('click', () => {
  const day = new Date().toISOString().slice(0, 10);
  const file = exportRoutes(library.list(), `${location.origin}${location.pathname}`);
  download(new Blob([file], { type: 'application/json' }), `maptracer-routes-${day}.json`);
});
$('#routes-import').addEventListener('click', () => $('#routes-file').click());
$('#routes-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  const readable = (hash) => {
    try {
      return Boolean(parseHash(`#${hash}`));
    } catch {
      return false;
    }
  };
  let entries;
  try {
    entries = parseExport(await file.text(), readable);
  } catch (err) {
    return toast(`Couldn’t import ${file.name}`, { description: err.message, category: 'error' });
  }
  const added = library.addMany(entries);
  renderRoutesList();
  if (added < 0) storageFailed();
  else if (!entries.length) toast('No routes in that file.');
  else if (!added) toast('Those routes are all saved already.');
  else toast(`Imported ${added} route${added === 1 ? '' : 's'}`, { description: added < entries.length ? `${entries.length - added} were saved already.` : undefined });
});

/* ---------- the main address ---------- */

// MapTracer lives at maptracer.app. The copy on GitHub Pages is for networks that block .app
// addresses; it says so at the top of the panel, with a link that opens the same route there.
// Browsers keep storage per address, so its saved routes don't follow on their own; the note says
// how to bring them.
const MAIN_ORIGIN = 'https://maptracer.app';
const onMainSite = /^((www\.)?maptracer\.app|localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
function syncMovedBanner() {
  if (onMainSite) return;
  $('#moved-banner').hidden = false;
  $('#moved-link').href = `${MAIN_ORIGIN}/${location.search}${location.hash}`;
  $('#moved-note').hidden = library.list().length === 0;
}
syncMovedBanner();

// Links shared from the copy (copied, as QR codes, in images and GPX files) point to the copy, so
// they open on the same networks. The switch in its banner points them to the main address.
function shareToMain() {
  return !onMainSite && prefs.get('shareMain') === true;
}
$('#share-main').checked = prefs.get('shareMain') === true;
$('#share-main').addEventListener('change', (e) => prefs.set('shareMain', e.target.checked));

/* ---------- view mode: what a shared link opens ---------- */

// The heading, and the start for directions. Kept up to date in the editor too, though hidden there.
function renderSummary() {
  const n = state.points.length;
  $('#view-title').textContent = state.title || 'Untitled route';
  const activity = state.mode === 'run' ? `Running at ${runPace()}` : MODES[state.mode].activity;
  $('#view-sub').textContent = `${numberFormat(0).format(n)} waypoint${n === 1 ? '' : 's'} · ${activity}`;
  const start = state.points[0];
  const directions = $('#directions');
  directions.href = start ? directionsLink(start, state.title ? `Start of ${state.title}` : 'Route start', navigator.userAgent) : '#';
  directions.target = directions.href.startsWith('http') ? '_blank' : ''; // a geo: link hands over to an app
  // The waypoints button only when some are hidden.
  $('#stops-toggle').hidden = state.points.every((p, i) => i === 0 || i === n - 1 || p.name);
}

function setShowAllStops(on) {
  showAllStops = on;
  const b = $('#stops-toggle');
  b.setAttribute('aria-pressed', String(on));
  b.title = on ? 'Show only the start, finish and named waypoints' : 'Show every waypoint';
  b.setAttribute('aria-label', b.title);
  renderMarkers();
}
$('#stops-toggle').addEventListener('click', () => setShowAllStops(!showAllStops));

// The page as a shared link shows it, or as the editor. Only the markup differs (.viewing hides the
// editor's controls and shows the view's); the route, its paths and its elevation carry over.
function setViewing(on) {
  viewing = on;
  document.documentElement.classList.toggle('viewing', on);
  // One filled button: Edit this route while viewing, Copy link in the editor.
  if (on) $('#copy-link').dataset.variant = 'outline';
  else $('#copy-link').removeAttribute('data-variant');
  setDrawing(!on);
}

// Opens the shared route in the editor, in place: the address loses ?share (without a history
// entry), and the route becomes this browser's own copy.
function startEditing({ quiet = false } = {}) {
  if (!viewing) return;
  setViewing(false);
  history.replaceState(history.state, '', editLink(location.href));
  lastHash = null; // so writing the address saves the route as the one the installed app reopens
  render();
  if (quiet) return;
  if (matchMedia('(max-width: 820px)').matches) openSidebar(true);
  toast('Editing your own copy', { description: 'Changes stay in your link. Copy it again to share them.' });
}
$('#edit-route').addEventListener('click', () => startEditing());

/* ---------- start ---------- */

for (const el of document.querySelectorAll('[data-icon]')) el.insertAdjacentHTML('afterbegin', ICONS[el.dataset.icon] || '');
setBaseLayer(state.layer);
setOverlays(state.overlays);
// A shared link without a route has nothing to show: open the editor.
if (viewing && initialHash.length <= 1) history.replaceState(null, '', editLink(location.href));
setViewing(viewing && initialHash.length > 1);
setProfileOpen(prefs.get('profileOpen') !== false);
syncUnits();
started = true;

// Opened from the home screen, the installed app starts with a bare URL: bring back the route
// that was open last instead of an empty map.
const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const startHash = initialHash.length > 1 ? initialHash : standalone && prefs.get('lastRoute') ? `#${prefs.get('lastRoute')}` : '';

if (startHash.length > 1 && applyHash(startHash)) {
  fitRoute(false);
} else if (viewing) {
  startEditing({ quiet: true }); // the link couldn't be read: say so (applyHash did) and open the editor
} else {
  if (startHash.length <= 1) {
    resetHistory();
    render();
  }
  const view = prefs.get('view');
  if (view && Number.isFinite(view.lat) && Number.isFinite(view.zoom)) map.setView([view.lat, view.lng], view.zoom);
}
