// GPX in and out.
//
// Export: the route as a track (what Garmin, Strava, Komoot etc. import as a course), including any
// path it follows, plus a <wpt> for every waypoint that has a name.
//
// Import: a GPX file's track, route or waypoints become editable waypoints. A recorded track can
// hold thousands of points, so it's simplified to the fewest waypoints that stay within a few
// meters of it, joined by straight segments so the shape is kept exactly.

import { haversine, simplify } from './geo.js';

const esc = (s) =>
  String(s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]);

const lon = (lng) => ((((lng + 180) % 360) + 360) % 360) - 180;

// `line` is the full route with `lineElevations` per point; `points` are the waypoints with
// `elevations`. Either elevation list may be null.
export function routeToGpx({ title, line, lineElevations, points, elevations, type, link }) {
  const name = esc(title || 'MapTracer route');
  const attrs = (p) => `lat="${p.lat.toFixed(6)}" lon="${lon(p.lng).toFixed(6)}"`;
  const eleTag = (e) => (e != null ? `<ele>${e.toFixed(1)}</ele>` : '');
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gpx version="1.1" creator="MapTracer" xmlns="http://www.topografix.com/GPX/1/1">',
    '  <metadata>',
    `    <name>${name}</name>`,
  ];
  if (link) lines.push(`    <link href="${esc(link)}"><text>Open in MapTracer</text></link>`);
  lines.push(`    <time>${new Date().toISOString()}</time>`, '  </metadata>');
  points.forEach((p, i) => {
    if (p.name) lines.push(`  <wpt ${attrs(p)}>${eleTag(elevations?.[i])}<name>${esc(p.name)}</name></wpt>`);
  });
  lines.push('  <trk>', `    <name>${name}</name>`);
  if (type) lines.push(`    <type>${esc(type)}</type>`);
  lines.push('    <trkseg>');
  line.forEach((p, i) => lines.push(`      <trkpt ${attrs(p)}>${eleTag(lineElevations?.[i])}</trkpt>`));
  lines.push('    </trkseg>', '  </trk>', '</gpx>', '');
  return lines.join('\n');
}

/* ---------- import ---------- */

const TOLERANCES_M = [2, 5, 10, 20, 50, 100, 200, 500];
const MAX_WAYPOINTS = 250;
const NAME_REACH_M = 50; // a named <wpt> this close to the line names the waypoint there

// What a track's or route's <type> says about the mode of transport.
const TYPE_MODES = [
  [/run|jog/i, 'run'],
  [/hik|walk|foot|trek/i, 'walk'],
  [/cycl|bik|ride|mtb/i, 'bike'],
  [/driv|car|motor/i, 'car'],
];

/**
 * Reads GPX text (in a browser: it uses DOMParser). Returns { kind: 'track' | 'route' |
 * 'waypoints', points: [{lat, lng, name}], named: [{lat, lng, name}], title, mode, creator, link,
 * tracks, routes }, or throws an Error with a message for the person.
 */
export function parseGpx(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error('The file isn’t valid XML, so it can’t be GPX.');
  const root = doc.documentElement;
  if (root.localName !== 'gpx') throw new Error('That isn’t a GPX file.');
  const child = (el, name) => el && [...el.children].find((c) => c.localName === name);
  const textOf = (el, name) => child(el, name)?.textContent.trim() || '';
  const all = (el, name) => [...el.getElementsByTagNameNS('*', name)];
  const point = (el) => {
    const lat = parseFloat(el.getAttribute('lat'));
    const lng = parseFloat(el.getAttribute('lon'));
    return Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 ? { lat, lng, name: textOf(el, 'name') } : null;
  };

  const metadata = child(root, 'metadata');
  const named = [...root.children].filter((c) => c.localName === 'wpt').map(point).filter(Boolean);
  const tracks = all(root, 'trk');
  const routes = all(root, 'rte');
  let kind = null;
  let points = [];
  let source = null;
  // A track is the exact line, so it wins over a route, which apps may re-route between points.
  for (const trk of tracks) {
    points = all(trk, 'trkpt').map(point).filter(Boolean);
    if (points.length) {
      kind = 'track';
      source = trk;
      for (const p of points) p.name = ''; // track points are a trace, not places
      break;
    }
  }
  if (!points.length) {
    for (const rte of routes) {
      points = all(rte, 'rtept').map(point).filter(Boolean);
      if (points.length) {
        kind = 'route';
        source = rte;
        break;
      }
    }
  }
  if (!points.length && named.length) {
    kind = 'waypoints';
    points = named.map((p) => ({ ...p }));
  }
  if (!points.length) throw new Error('There’s no track, route or waypoint in this file.');

  const type = textOf(source, 'type');
  return {
    kind,
    points,
    named,
    title: textOf(source, 'name') || textOf(metadata, 'name'),
    mode: TYPE_MODES.find(([re]) => re.test(type))?.[1] || null,
    creator: root.getAttribute('creator') || '',
    link: child(metadata, 'link')?.getAttribute('href') || '',
    tracks: tracks.length,
    routes: routes.length,
  };
}

/**
 * Turns parsed GPX into waypoints to edit. Returns { points: [{lat, lng, name}], tolerance }, where
 * tolerance is how far (meters) the simplified line may stray from a track, or 0 if nothing was
 * simplified. Named <wpt> points near a track are always kept, and lend it their names.
 */
export function prepareImport(gpx, maxWaypoints = MAX_WAYPOINTS) {
  const pts = gpx.points;
  const keep = new Map(); // index -> name
  if (gpx.kind === 'track') {
    for (const w of gpx.named) {
      let best = -1;
      let bestD = NAME_REACH_M;
      pts.forEach((p, i) => {
        const d = haversine(p, w);
        if (d <= bestD) [best, bestD] = [i, d];
      });
      if (best >= 0 && !keep.has(best)) keep.set(best, w.name);
    }
  } else {
    pts.forEach((p, i) => p.name && keep.set(i, p.name));
  }
  // Routes and waypoint lists are kept point for point unless there are a great many.
  const limit = gpx.kind === 'track' ? maxWaypoints : Math.max(maxWaypoints, 1000);
  let indexes = pts.map((_, i) => i);
  let tolerance = 0;
  if (gpx.kind === 'track' || pts.length > limit) {
    for (const t of TOLERANCES_M) {
      tolerance = t;
      indexes = simplify(pts, t, [...keep.keys()]);
      if (indexes.length <= limit) break;
    }
  }
  return {
    points: indexes.map((i) => ({ lat: pts[i].lat, lng: pts[i].lng, name: keep.get(i) || '' })),
    tolerance,
  };
}
