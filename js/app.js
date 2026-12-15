// MapTracer: draw a route waypoint by waypoint on OpenStreetMap layers. Waypoints are joined by
// straight lines (no routing engine), and the route lives in the URL fragment, so the page needs
// no server, account or API key.

import {
  UNITS,
  clamp,
  cumulative,
  distanceParts,
  elevationAt,
  formatDistance,
  formatElevation,
  gradeAt,
  haversine,
  interpolate,
  numberFormat,
  pointAtDistance,
} from './geo.js';
import { buildHash, encodePoints, parseHash } from './codec.js';
import { computeProfile } from './elevation.js';
import { drawProfile } from './profile.js';
import { DEFAULT_LAYER, LAYERS, OVERLAYS } from './layers.js';
import { EXPORT_SIZES, renderRouteImage } from './export.js';
import { routeToGpx } from './gpx.js';
import { ICONS } from './icons.js';

const L = window.L;
const $ = (sel) => document.querySelector(sel);
const ROUTE_COLOR = '#d6246e';
// Read before anything can rewrite the URL: setting up layers fires events that write the fragment.
const initialHash = location.hash;
let started = false;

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
const state = {
  points: [], // { id, lat, lng, name }
  title: '',
  units: UNITS[prefs.get('units')] ? prefs.get('units') : localeUnits(),
  layer: LAYERS[prefs.get('layer')] ? prefs.get('layer') : DEFAULT_LAYER,
  overlays: Array.isArray(savedOverlays) ? savedOverlays.filter((k) => OVERLAYS[k]) : [],
  selectedId: null,
  drawing: true,
};
let nextId = 1;
const makePoint = (lat, lng, name = '') => ({ id: nextId++, lat, lng, name });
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
const hoverPane = map.createPane('hover');
hoverPane.style.zIndex = 650;
hoverPane.style.pointerEvents = 'none';

const tileLayer = (def) =>
  L.tileLayer(def.url, {
    attribution: def.attribution,
    subdomains: def.subdomains || 'abc',
    maxNativeZoom: def.maxNativeZoom,
    maxZoom: 19,
    crossOrigin: true, // same CORS mode as the image export, so it can reuse cached tiles
  });
const baseLayers = Object.fromEntries(Object.entries(LAYERS).map(([k, d]) => [k, tileLayer(d)]));
const overlayLayers = Object.fromEntries(Object.entries(OVERLAYS).map(([k, d]) => [k, tileLayer(d)]));
let applyingHash = false;
let hideSearchResults = () => {}; // replaced once the search control exists

L.control
  .layers(
    Object.fromEntries(Object.entries(LAYERS).map(([k, d]) => [d.name, baseLayers[k]])),
    Object.fromEntries(Object.entries(OVERLAYS).map(([k, d]) => [d.name, overlayLayers[k]])),
    { position: 'topright' },
  )
  .addTo(map);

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
  if (!applyingHash) prefs.set('layer', key);
  writeHash();
});
map.on('overlayadd overlayremove', () => {
  state.overlays = Object.keys(overlayLayers).filter((k) => map.hasLayer(overlayLayers[k]));
  if (!applyingHash) prefs.set('overlays', state.overlays);
  writeHash();
});

L.control.zoom({ position: 'topright' }).addTo(map);

const ToolsControl = L.Control.extend({
  options: { position: 'topright' },
  onAdd() {
    const el = L.DomUtil.create('div', 'leaflet-bar mt-bar');
    el.innerHTML = `
      <button type="button" id="draw-toggle" aria-pressed="true">${ICONS.pencil}</button>
      <button type="button" id="locate" title="Go to my location" aria-label="Go to my location">${ICONS.locate}</button>`;
    L.DomEvent.disableClickPropagation(el);
    return el;
  },
});

const RouteButton = L.Control.extend({
  options: { position: 'topleft' },
  onAdd() {
    const el = L.DomUtil.create('button', 'mt-route-btn');
    el.type = 'button';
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
        <input type="search" placeholder="Search places, or lat, lng" aria-label="Search places" enterkeyhint="search" autocomplete="off" spellcheck="false">
        <button type="submit" aria-label="Search">${ICONS.search}</button>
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
new ToolsControl().addTo(map);
let scaleControl = null;

// Route layers: a white casing under the coloured line keeps it legible on any base layer,
// and a wide invisible line on top makes it easy to hover.
const casing = L.polyline([], { color: '#fff', weight: 8, opacity: 0.9, interactive: false }).addTo(map);
const routeLine = L.polyline([], { color: ROUTE_COLOR, weight: 4, interactive: false }).addTo(map);
const hitLine = L.polyline([], { color: '#000', opacity: 0, weight: 18, className: 'route-hit' }).addTo(map);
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
let dragging = false;
let lastDragEnd = 0;

map.on('click', (e) => {
  hideSearchResults();
  // A click lands right after some drags end; don't turn it into a waypoint.
  if (!state.drawing || dragging || performance.now() - lastDragEnd < 300) return;
  state.points.push(makePoint(e.latlng.lat, e.latlng.lng));
  commit();
  const list = $('#waypoints');
  list.scrollTop = list.scrollHeight;
});
map.on('zoomend', renderMidpoints);
map.on('moveend', () => {
  const c = map.getCenter();
  prefs.set('view', { lat: +c.lat.toFixed(5), lng: +c.lng.toFixed(5), zoom: map.getZoom() });
});

hitLine.on('mousemove', (e) => {
  if (!dragging) setHover(distanceAlongRoute(e.latlng));
});
hitLine.on('mouseout', clearHover);

function fitRoute(animate = true) {
  const pts = state.points;
  if (!pts.length) return;
  if (pts.length === 1) map.setView([pts[0].lat, pts[0].lng], Math.max(map.getZoom(), 14), { animate });
  else map.fitBounds(L.latLngBounds(pts.map((p) => [p.lat, p.lng])), { padding: [48, 48], maxZoom: 17, animate });
}

// Distance along the route of the point on it nearest to `latlng` (measured on screen).
function distanceAlongRoute(latlng) {
  const pts = state.points;
  const cum = cumulative(pts);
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

/* ---------- rendering ---------- */

function render() {
  renderRoute();
  renderMarkers();
  renderMidpoints();
  renderList();
  scheduleElevation();
  renderStats();
  renderProfile();
  writeHash();
  updateButtons();
}

// The cheap subset, run on every pointer move while a waypoint is dragged.
function renderLive() {
  renderRoute();
  renderStats();
  renderListMetrics();
}

function renderRoute() {
  const ll = state.points.map((p) => [p.lat, p.lng]);
  casing.setLatLngs(ll);
  routeLine.setLatLngs(ll);
  hitLine.setLatLngs(ll);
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
    const selected = p.id === state.selectedId;
    const m = L.marker([p.lat, p.lng], {
      icon: markerIcon(i, n, selected),
      draggable: true,
      autoPan: true,
      keyboard: false,
      zIndexOffset: selected ? 1000 : 0,
    });
    if (p.name) m.bindTooltip(p.name, { direction: 'top', offset: [0, -14] });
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
    markers.set(p.id, m);
    markerLayer.addLayer(m);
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
  if (dragging) return;
  const pts = state.points;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = map.latLngToLayerPoint([pts[i].lat, pts[i].lng]);
    const b = map.latLngToLayerPoint([pts[i + 1].lat, pts[i + 1].lng]);
    if (a.distanceTo(b) < 56) continue; // too short on screen to fit a handle
    const mid = interpolate(pts[i], pts[i + 1], 0.5);
    const handle = L.marker([mid.lat, mid.lng], {
      icon: midIcon,
      draggable: true,
      pane: 'midpoints',
      keyboard: false,
      title: 'Click or drag to add a waypoint here',
    });
    let inserted = null;
    handle.on('click', () => {
      state.points.splice(i + 1, 0, makePoint(mid.lat, mid.lng));
      commit();
    });
    handle.on('dragstart', () => {
      dragging = true;
      clearHover();
      inserted = makePoint(mid.lat, mid.lng);
      state.points.splice(i + 1, 0, inserted);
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

function renderStats() {
  const cum = cumulative(state.points);
  const total = cum.length ? cum[cum.length - 1] : 0;
  const dist = distanceParts(total, state.units);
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
  $('#route-btn-label').textContent = n ? `${dist.value} ${dist.unit}` : 'Route';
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
          <div class="wp-meta"><span class="wp-cum" title="Distance from start"></span><span class="wp-leg" title="From the previous waypoint"></span><span class="wp-elev" title="Elevation"></span></div>
        </div>
        <button type="button" class="icon-btn wp-del" title="Delete waypoint" aria-label="Delete waypoint ${i + 1}">${ICONS.x}</button>`;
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

function renderListMetrics() {
  const cum = cumulative(state.points);
  const wpElev = elevReady() ? elev.wp : null;
  const items = listEl.children;
  state.points.forEach((p, i) => {
    const li = items[i];
    if (!li) return;
    li.querySelector('.wp-cum').textContent = formatDistance(cum[i], state.units, { auto: false });
    li.querySelector('.wp-leg').textContent = i ? `+${formatDistance(cum[i] - cum[i - 1], state.units)}` : '';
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
  // Item centres in list-content coordinates, measured once before anything moves.
  const rects = items.map((el) => el.getBoundingClientRect());
  const centres = rects.map((r) => r.top - listTop + startScroll + r.height / 2);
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
    const centre = centres[from] + dy;
    to = centres.filter((c, j) => j !== from && c < centre).length;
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
  // replaceState, not location.hash: no history entry per edit, and no hashchange event.
  history.replaceState(null, '', `${location.pathname}${location.search}${h ? '#' + h : ''}`);
}

function writeHashSoon() {
  clearTimeout(hashTimer);
  hashTimer = setTimeout(writeHash, 400);
}

/** Loads the route in a fragment. Returns true if it held any waypoints. */
function applyHash(hash) {
  let parsed = null;
  try {
    parsed = parseHash(hash);
  } catch (err) {
    console.warn(err);
    toast('The route in this link couldn’t be read.');
  }
  applyingHash = true;
  state.points = parsed ? parsed.points.map((p, i) => makePoint(p.lat, p.lng, parsed.names[i] || '')) : [];
  state.title = parsed?.title || '';
  state.selectedId = null;
  if (parsed) {
    if (parsed.units) state.units = parsed.units;
    setBaseLayer(LAYERS[parsed.layer] ? parsed.layer : DEFAULT_LAYER);
    setOverlays(parsed.overlays);
  }
  applyingHash = false;
  $('#title').value = state.title;
  resetHistory();
  syncUnits();
  render();
  return state.points.length > 0;
}

window.addEventListener('hashchange', () => {
  // Only a fragment we didn't write ourselves: someone pasted a different link into this tab.
  if (location.hash.replace(/^#/, '') === lastHash) return;
  if (applyHash(location.hash)) fitRoute();
});

/* ---------- elevation ---------- */

let elev = { key: '', status: 'idle' }; // status: idle | loading | ready | error
let elevTimer = 0;
let elevGen = 0;
let elevPromise = Promise.resolve();
const routeKey = () => (state.points.length ? encodePoints(state.points) : '');
const elevReady = () => elev.status === 'ready' && elev.key === routeKey();

function scheduleElevation({ force = false, delay = 350 } = {}) {
  const key = routeKey();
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
  elevTimer = setTimeout(runElevation, delay);
}

function runElevation() {
  elevTimer = 0;
  const gen = elevGen;
  const key = elev.key;
  elevPromise = computeProfile(state.points)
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
    });
  return elevPromise;
}

/** Resolves once elevation for the current route has been fetched (or has failed). */
function ensureElevation() {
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
    line: v('--accent'),
    fillTop: v('--profile-fill-top'),
    fillBottom: v('--profile-fill-bottom'),
    grid: v('--line'),
    text: v('--muted'),
    mark: v('--muted'),
    hover: v('--ink'),
    bg: v('--panel'),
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
      marks: elev.cum,
      units: state.units,
      colors: themeColors(),
      hoverD: elevReady() ? hoverD : null,
      dim: !elevReady(),
    });
    if (!profileGeom && elevReady()) message = 'No elevation data for this area.';
  }
  $('#profile-msg').hidden = !message;
  $('#profile-msg-text').textContent = message;
  $('#profile-retry').hidden = elev.status !== 'error' || n < 2;
  $('#profile-summary').textContent =
    elevReady() && elev.min != null
      ? `Low ${formatElevation(elev.min, state.units)} · High ${formatElevation(elev.max, state.units)}`
      : '';
}

function setHover(d) {
  if (!elevReady() || !(elev.samples.length > 1)) return;
  hoverD = clamp(d, 0, elev.cum[elev.cum.length - 1]);
  const p = pointAtDistance(elev.points, elev.cum, hoverD);
  hoverMarker.setLatLng([p.lat, p.lng]);
  if (!map.hasLayer(hoverMarker)) hoverMarker.addTo(map);
  renderProfile();
  const tip = $('#profile-tip');
  const e = elevationAt(elev.samples, hoverD);
  const g = gradeAt(elev.samples, hoverD);
  tip.textContent = [
    formatDistance(hoverD, state.units, { auto: false }),
    e != null ? formatElevation(e, state.units) : null,
    g != null ? `${g >= 0 ? '+' : '−'}${Math.abs(g * 100).toFixed(1)}%` : null,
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
  for (const id of ['#copy-link', '#export-image', '#export-gpx']) $(id).disabled = n < 1;
}

$('#undo').addEventListener('click', undo);
$('#redo').addEventListener('click', redo);
$('#fit').addEventListener('click', () => fitRoute());
$('#reverse').addEventListener('click', () => {
  state.points.reverse();
  commit();
});
$('#loop').addEventListener('click', () => {
  const [start] = state.points;
  state.points.push(makePoint(start.lat, start.lng));
  commit();
});
$('#outback').addEventListener('click', () => {
  const back = state.points.slice(0, -1).reverse();
  state.points.push(...back.map((p) => makePoint(p.lat, p.lng)));
  commit();
});
$('#clear').addEventListener('click', () => {
  state.points = [];
  state.selectedId = null;
  commit();
  toast('Route cleared.', { label: 'Undo', run: undo });
});

function syncUnits() {
  for (const b of document.querySelectorAll('[data-units]')) b.setAttribute('aria-pressed', String(b.dataset.units === state.units));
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
    prefs.set('units', state.units);
    syncUnits();
    renderStats();
    renderListMetrics();
    renderProfile();
    writeHash();
  });
}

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
      // Nominatim's policy: one request per user action (no type-ahead), which this is.
      const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=6&accept-language=${encodeURIComponent(navigator.language || 'en')}&q=${encodeURIComponent(q)}`;
      const res = await fetch(url);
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
            map.fitBounds([[s, w], [n, e2]], { maxZoom: 16 });
            hideSearchResults();
          });
          li.append(b);
          return li;
        }),
      );
      results.hidden = false;
    } catch (err) {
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

$('#copy-link').addEventListener('click', async () => {
  writeHash();
  try {
    await navigator.clipboard.writeText(location.href);
    toast('Link copied. It holds the whole route.');
  } catch {
    window.prompt('Copy this link:', location.href);
  }
});

$('#export-gpx').addEventListener('click', async () => {
  writeHash();
  await ensureElevation();
  const gpx = routeToGpx({
    title: state.title,
    points: state.points,
    elevations: elevReady() ? elev.wp : null,
    link: location.href,
  });
  download(new Blob([gpx], { type: 'application/gpx+xml' }), `${fileSlug()}.gpx`);
});

const exportDialog = $('#export-dialog');
const exportCanvas = $('#export-canvas');
let exportToken = 0;

function exportOptions() {
  return {
    size: exportDialog.querySelector('input[name="exp-size"]:checked')?.value || 'landscape',
    stats: $('#exp-stats').checked,
    profile: $('#exp-profile').checked,
    numbers: $('#exp-numbers').checked,
    soften: $('#exp-soften').checked,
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
  if (options.stats || options.profile) await ensureElevation();
  if (token !== exportToken) return;
  const canvas = document.createElement('canvas');
  try {
    await renderRouteImage(canvas, {
      points: state.points,
      title: state.title,
      units: state.units,
      layer: state.layer,
      overlays: state.overlays,
      elevation: elevReady() ? elev : null,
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
  for (const k of ['stats', 'profile', 'numbers', 'soften']) if (k in savedExport) $(`#exp-${k}`).checked = !!savedExport[k];
}
if (!('ClipboardItem' in window)) $('#export-copy').hidden = true;

$('#export-image').addEventListener('click', () => {
  $('#exp-layer').textContent = [LAYERS[state.layer].name, ...state.overlays.map((k) => OVERLAYS[k].name)].join(' + ');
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

/* ---------- dialogs, drawer, toast, keyboard ---------- */

for (const dialog of document.querySelectorAll('dialog')) {
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog || e.target.closest('[data-close]')) dialog.close();
  });
}
$('#help-btn').addEventListener('click', () => $('#help-dialog').showModal());

function openSidebar(open) {
  $('#sidebar').classList.toggle('open', open);
  $('#scrim').hidden = !open;
}
$('#sidebar-close').addEventListener('click', () => openSidebar(false));
$('#scrim').addEventListener('click', () => openSidebar(false));
matchMedia('(max-width: 820px)').addEventListener('change', () => openSidebar(false));

let toastTimer = 0;
function toast(text, action) {
  const el = $('#toast');
  el.replaceChildren(text);
  if (action) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = action.label;
    b.addEventListener('click', () => {
      action.run();
      el.classList.remove('show');
    });
    el.append(b);
  }
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), action ? 6000 : 2800);
}

document.addEventListener('keydown', (e) => {
  if (e.target.closest?.('input, textarea, select, [contenteditable="true"]') || document.querySelector('dialog[open]')) return;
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

/* ---------- start ---------- */

for (const el of document.querySelectorAll('[data-icon]')) el.insertAdjacentHTML('afterbegin', ICONS[el.dataset.icon] || '');
setBaseLayer(state.layer);
setOverlays(state.overlays);
setDrawing(true);
setProfileOpen(prefs.get('profileOpen') !== false);
syncUnits();
started = true;

if (initialHash.length > 1 && applyHash(initialHash)) {
  fitRoute(false);
} else {
  if (initialHash.length <= 1) {
    resetHistory();
    render();
  }
  const view = prefs.get('view');
  if (view && Number.isFinite(view.lat) && Number.isFinite(view.zoom)) map.setView([view.lat, view.lng], view.zoom);
}
