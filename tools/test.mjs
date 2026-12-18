// Unit checks for the pure modules: node tools/test.mjs
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { buildHash, decodePoints, encodePoints, parseHash, retitleHash } from '../js/codec.js';
import {
  climb,
  cumulative,
  elevationAt,
  formatDistance,
  haversine,
  interpolate,
  pointAtDistance,
  sampleDistances,
} from '../js/geo.js';
import { heightColor, niceStep } from '../js/profile.js';
import { makeQr } from '../js/qr.js';
import { durationParts, routeMode, speedFor, timeAt, timeline } from '../js/pace.js';
import { RoutingError, decodePolyline, routeLocal } from '../js/routing.js';
import { prepareImport } from '../js/gpx.js';
import { arrowSpots, distanceAt, distanceRuns, heightRuns, simplify } from '../js/geo.js';
import { directionsLink, editLink, isShareUrl, viewLink } from '../js/share.js';
import { mostlyInside, suggestNames, uniqueName } from '../js/naming.js';
import { createLibrary, exportRoutes, parseExport } from '../js/library.js';
import { Queue, parseRequest, refererFor } from '../proxy/src/core.js';
import { FILES, sha256 } from './vendor.mjs';
import { stamp } from './stamp.mjs';

let passed = 0;
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test('polyline codec round-trips at 1e-5 precision', () => {
  const pts = [
    { lat: 32.71574, lng: -117.16109 },
    { lat: 32.72, lng: -117.15 },
    { lat: -33.86882, lng: 151.20929 },
    { lat: 89.99999, lng: 179.99999 },
    { lat: -89.99999, lng: -180 },
    { lat: 0, lng: 0 },
    { lat: 51.5, lng: 361.25 }, // a click on a wrapped world copy
  ];
  const back = decodePoints(encodePoints(pts));
  assert.equal(back.length, pts.length);
  back.forEach((p, i) => {
    assert.ok(Math.abs(p.lat - pts[i].lat) < 5e-6, `lat ${i}`);
    assert.ok(Math.abs(p.lng - pts[i].lng) < 5e-6, `lng ${i}`);
  });
});

test('encoded route uses only URL-safe characters', () => {
  const pts = Array.from({ length: 200 }, (_, i) => ({ lat: Math.sin(i) * 80, lng: Math.cos(i * 1.7) * 179 }));
  assert.match(encodePoints(pts), /^[A-Za-z0-9_-]+$/);
  assert.match(buildHash({ points: pts, title: 'Ünïcödé & #stuff', units: 'imperial', overlays: [] }), /^[A-Za-z0-9_-]+$/);
});

test('random routes round-trip exactly after rounding', () => {
  for (let run = 0; run < 50; run++) {
    const pts = Array.from({ length: 1 + Math.floor(Math.random() * 40) }, () => ({
      lat: Math.round((Math.random() * 170 - 85) * 1e5) / 1e5,
      lng: Math.round((Math.random() * 360 - 180) * 1e5) / 1e5,
    }));
    for (const back of [decodePoints(encodePoints(pts)), parseHash(buildHash({ points: pts, title: '', overlays: [] })).points]) {
      back.forEach((p, i) => {
        assert.ok(Math.abs(p.lat - pts[i].lat) < 1e-9);
        assert.ok(Math.abs(p.lng - pts[i].lng) < 1e-9);
      });
    }
  }
});

test('damaged routes throw instead of loading garbage', () => {
  assert.throws(() => decodePoints('ab*c'));
  const s = encodePoints([{ lat: 10.5, lng: 20.25 }]);
  assert.throws(() => decodePoints(s.slice(0, -1)));
  const hash = buildHash({ points: [{ lat: 32.7, lng: -117.1 }, { lat: 32.71, lng: -117.12 }], title: 'Loop', overlays: [] });
  assert.throws(() => parseHash('#' + hash.slice(0, -2)), 'cut short');
  for (let i = 0; i < hash.length; i++) {
    const c = hash[i] === 'A' ? 'B' : 'A';
    assert.throws(() => parseHash('#' + hash.slice(0, i) + c + hash.slice(i + 1)), `changed character ${i}`);
  }
});

test('the packed link carries every field', () => {
  const state = {
    points: [
      { lat: 1, lng: 2, name: 'Trailhead, north' },
      { lat: 1.1, lng: 2.1, name: '', follow: true },
      { lat: 1.2, lng: 2.2, name: 'Summit & café = 100% 🏔️', follow: false },
      { lat: 1.3, lng: 2.3, name: 'Lookout 2', follow: true },
    ],
    title: 'Sunday loop #3',
    units: 'imperial',
    mode: 'run',
    runKmh: 11.25,
    engine: 'local',
    layer: 'sat',
    overlays: ['hiking', 'cycling'],
  };
  const parsed = parseHash('#' + buildHash(state));
  assert.equal(parsed.title, 'Sunday loop #3');
  assert.deepEqual(parsed.names, ['Trailhead, north', '', 'Summit & café = 100% 🏔️', 'Lookout 2']);
  assert.deepEqual(parsed.follow, [true, false, true]);
  assert.deepEqual(
    [parsed.units, parsed.mode, parsed.runKmh, parsed.engine, parsed.layer, parsed.overlays],
    ['imperial', 'run', 11.3, 'local', 'sat', ['hiking', 'cycling']],
  );
  assert.deepEqual(parsed.points.map((p) => [p.lat, p.lng]), [[1, 2], [1.1, 2.1], [1.2, 2.2], [1.3, 2.3]]);
});

test('every mode, router, layer and overlay set survives', () => {
  const points = [{ lat: 0, lng: 0 }, { lat: 0.01, lng: 0.01, follow: true }];
  for (const mode of ['walk', 'run', 'bike', 'car'])
    for (const engine of ['osrm', 'local'])
      for (const layer of ['osm', 'topo', 'cyclosm', 'hot', 'sat'])
        for (const overlays of [[], ['hiking'], ['cycling'], ['hiking', 'cycling']])
          for (const units of ['metric', 'imperial']) {
            const p = parseHash('#' + buildHash({ points, title: '', units, mode, runKmh: 8.5, engine, layer, overlays }));
            assert.deepEqual([p.mode, p.engine, p.layer, p.overlays, p.units], [mode, engine, layer, overlays, units]);
            assert.equal(p.runKmh, mode === 'run' ? 8.5 : 10);
          }
});

test('defaults cost nothing, and a missing setting reads back as its default', () => {
  const points = [{ lat: 32.7, lng: -117.1 }, { lat: 32.71, lng: -117.12 }];
  const base = { points, title: '', overlays: [] };
  const plain = buildHash({ ...base, units: 'metric', mode: 'walk', runKmh: 10, engine: 'osrm', layer: 'osm' });
  const parsed = parseHash('#' + plain);
  assert.deepEqual([parsed.units, parsed.mode, parsed.engine, parsed.layer, parsed.runKmh], ['metric', 'walk', 'osrm', 'osm', 10]);
  const custom = buildHash({ ...base, units: 'imperial', mode: 'walk', engine: 'osrm', layer: 'osm' });
  assert.ok(custom.length > plain.length && custom.length <= plain.length + 2, `${plain.length} vs ${custom.length}`);
  // Run at the default speed doesn't spend 9 bits on it.
  const run = buildHash({ ...base, mode: 'run', runKmh: 10 });
  assert.equal(parseHash('#' + run).runKmh, 10);
  assert.ok(run.length < buildHash({ ...base, mode: 'run', runKmh: 12 }).length);
});

test('a waypoint on a wrapped world copy stays in place', () => {
  const pts = [{ lat: 51.5, lng: 361.25 }, { lat: 51.6, lng: 362 }];
  const back = parseHash('#' + buildHash({ points: pts, title: '', overlays: [] })).points;
  assert.ok(Math.abs(back[0].lng - 1.25) < 1e-9 && Math.abs(back[1].lng - 2) < 1e-9);
});

test('a title-only route, and an empty one', () => {
  assert.equal(parseHash('#' + buildHash({ points: [], title: 'Ideas', overlays: [] })).title, 'Ideas');
  assert.equal(buildHash({ points: [], title: '', units: 'metric', layer: 'osm', overlays: [] }), '');
});

test('older readable links still open', () => {
  const r = encodePoints([{ lat: 1, lng: 2 }, { lat: 1.1, lng: 2.1 }, { lat: 1.2, lng: 2.2 }]);
  const old = parseHash(`#r=${r}&n=Start,,End%2C%20top&f=g&e=local&t=Old%20one&u=mi&m=run&s=11&l=topo&o=hiking`);
  assert.deepEqual(old.names, ['Start', '', 'End, top']);
  assert.deepEqual(old.follow, [true, false]);
  assert.deepEqual([old.title, old.units, old.mode, old.runKmh, old.engine, old.layer], ['Old one', 'imperial', 'run', 11, 'local', 'topo']);
  const bare = parseHash(`#r=${r}`);
  assert.deepEqual([bare.units, bare.mode, bare.engine, bare.layer], ['metric', 'walk', 'osrm', 'osm']);
});

test('ordinary page anchors are not mistaken for routes', () => {
  assert.equal(parseHash('#section-2'), null);
  assert.equal(parseHash('#top'), null);
  assert.equal(parseHash(''), null);
  assert.equal(parseHash('#foo bar'), null);
});

test('packed links are shorter than the readable ones', () => {
  let seed = 3;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  let lat = 32.7157;
  let lng = -117.1611;
  const points = [];
  for (let i = 0; i < 20; i++) {
    points.push({ lat, lng, name: i === 10 ? 'Summit' : '', follow: i > 0 });
    lat += ((150 + rnd() * 450) * Math.cos(rnd() * 6.28)) / 111000;
    lng += ((150 + rnd() * 450) * Math.sin(rnd() * 6.28)) / 93500;
  }
  const packed = buildHash({ points, title: 'Lunch walk', units: 'imperial', mode: 'run', runKmh: 11, engine: 'osrm', layer: 'topo', overlays: ['hiking'] });
  const readable = `r=${encodePoints(points)}&n=${',,,,,,,,,,Summit'}&f=-_A&t=Lunch%20walk&u=mi&m=run&s=11&l=topo&o=hiking`;
  assert.ok(packed.length < readable.length * 0.85, `${packed.length} vs ${readable.length}`);
});

test('haversine matches known distances', () => {
  // London to Paris is about 343.5 km great-circle.
  const d = haversine({ lat: 51.5074, lng: -0.1278 }, { lat: 48.8566, lng: 2.3522 });
  assert.ok(Math.abs(d - 343500) < 1500, `got ${d}`);
  // One degree of latitude is about 111.2 km.
  assert.ok(Math.abs(haversine({ lat: 0, lng: 0 }, { lat: 1, lng: 0 }) - 111195) < 50);
});

test('cumulative distance and point lookup agree', () => {
  const pts = [
    { lat: 0, lng: 0 },
    { lat: 0, lng: 1 },
    { lat: 1, lng: 1 },
  ];
  const cum = cumulative(pts);
  assert.equal(cum[0], 0);
  assert.ok(Math.abs(cum[2] - 2 * 111195) < 100);
  const mid = pointAtDistance(pts, cum, cum[1] / 2);
  assert.ok(Math.abs(mid.lng - 0.5) < 1e-9 && Math.abs(mid.lat) < 1e-9);
  assert.deepEqual(pointAtDistance(pts, cum, -5), { lat: 0, lng: 0 });
  assert.deepEqual(pointAtDistance(pts, cum, 1e9), { lat: 1, lng: 1 });
});

test('interpolation follows the straight line drawn on a Mercator map', () => {
  const m = interpolate({ lat: 0, lng: 0 }, { lat: 60, lng: 0 }, 0.5);
  assert.ok(m.lat > 30 && m.lat < 40, `got ${m.lat}`);
});

test('samples are evenly spaced, bounded, and include waypoints', () => {
  const ds = sampleDistances(5000, [0, 1234.5, 5000], 800, 10);
  assert.equal(ds[0], 0);
  assert.equal(ds[ds.length - 1], 5000);
  assert.ok(ds.includes(1234.5));
  assert.ok(ds.length <= 802);
  assert.equal(sampleDistances(0, [0], 800, 10).length, 0);
  assert.ok(sampleDistances(1e7, [0, 1e7]).length <= 802);
});

test('climb ignores noise below the threshold', () => {
  assert.deepEqual(climb([100, 101, 100, 101, 100, 101]), { up: 0, down: 0 });
  const { up, down } = climb([0, 10, 20, 15, 5, 30]);
  assert.equal(up, 45);
  assert.equal(down, 15);
  assert.deepEqual(climb([null, 5, null, 12]), { up: 7, down: 0 });
});

test('elevationAt interpolates between samples', () => {
  const s = [
    { d: 0, e: 100 },
    { d: 100, e: 200 },
    { d: 200, e: null },
    { d: 300, e: 50 },
  ];
  assert.equal(elevationAt(s, 50), 150);
  assert.equal(elevationAt(s, -10), 100);
  assert.equal(elevationAt(s, 999), 50);
  assert.equal(elevationAt([], 5), null);
});

test('distance formatting switches units sensibly', () => {
  assert.equal(formatDistance(850, 'metric'), '850 m');
  assert.equal(formatDistance(12345, 'metric'), '12.35 km');
  assert.equal(formatDistance(100, 'imperial'), '328 ft');
  assert.equal(formatDistance(1609.344 * 3, 'imperial'), '3.00 mi');
  assert.equal(formatDistance(850, 'metric', { auto: false }), '0.85 km');
});

test('nice tick steps', () => {
  assert.equal(niceStep(100, 5), 20);
  assert.equal(niceStep(7.3, 4), 2);
  assert.equal(niceStep(0.9, 4), 0.2);
  assert.equal(niceStep(1234, 3), 500);
});

test('moving-time model: sensible speeds by mode and grade', () => {
  const kmh = (mode, g) => speedFor(mode, g) * 3.6;
  assert.ok(Math.abs(kmh('walk', 0) - 5.04) < 0.05);
  assert.ok(kmh('walk', -0.05) > kmh('walk', 0) && kmh('walk', 0.2) < 3);
  assert.ok(kmh('bike', 0) > 19 && kmh('bike', 0) < 25, `bike flat ${kmh('bike', 0)}`);
  assert.ok(kmh('bike', 0.08) < 10 && kmh('bike', 0.08) >= 4);
  assert.equal(Math.round(kmh('bike', -0.2)), 40);
  assert.equal(Math.round(kmh('car', 0.1)), 60);
  const flat = timeline('walk', null, 5040);
  assert.ok(Math.abs(flat[flat.length - 1].t - 3600) < 5); // Tobler: 5.04 km/h on the flat
  const hill = timeline('walk', [{ d: 0, e: 0 }, { d: 1000, e: 100 }, { d: 2000, e: 100 }], 2000);
  assert.ok(hill[hill.length - 1].t > timeline('walk', null, 2000)[1].t);
  assert.ok(Math.abs(timeAt(flat, 2520) - flat[1].t / 2) < 0.01);
});

test('running: your speed on the flat, hills as for walking, walking paths', () => {
  const kmh = (g, set) => speedFor('run', g, set) * 3.6;
  assert.ok(Math.abs(kmh(0, 12) - 12) < 1e-9);
  assert.ok(Math.abs(kmh(0.1, 12) / 12 - speedFor('walk', 0.1) / speedFor('walk', 0)) < 1e-9);
  assert.ok(kmh(0.1, 12) < 12 && kmh(-0.05, 12) > 12);
  const flat = timeline('run', null, 10000, 12);
  assert.ok(Math.abs(flat[1].t - 3000) < 1e-6); // 10 km at 12 km/h is 50 minutes
  assert.equal(routeMode('run'), 'walk');
  assert.equal(routeMode('bike'), 'bike');
});

test('durations read as minutes, then h:mm', () => {
  assert.deepEqual(durationParts(0), { value: '0', unit: 'min' });
  assert.deepEqual(durationParts(20), { value: '1', unit: 'min' });
  assert.deepEqual(durationParts(42 * 60), { value: '42', unit: 'min' });
  assert.deepEqual(durationParts(3600 + 5 * 60), { value: '1:05', unit: 'h' });
  assert.deepEqual(durationParts(50 * 3600), { value: '50:00', unit: 'h' });
});

test('decodes OSRM / Google encoded polylines', () => {
  const pts = decodePolyline('_p~iF~ps|U_ulLnnqC_mqNvxq`@', 1e5);
  assert.deepEqual(pts, [
    { lat: 38.5, lng: -120.2 },
    { lat: 40.7, lng: -120.95 },
    { lat: 43.252, lng: -126.453 },
  ]);
});

test('every file the service worker pre-caches exists', () => {
  const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  const list = sw.match(/const SHELL = \[([\s\S]*?)\];/)[1].match(/'([^']+)'/g).map((q) => q.slice(1, -1));
  assert.ok(list.length > 10);
  for (const path of list) if (path !== './') assert.ok(existsSync(new URL(`../${path}`, import.meta.url)), `missing ${path}`);
  const manifest = JSON.parse(readFileSync(new URL('../manifest.webmanifest', import.meta.url), 'utf8'));
  for (const icon of manifest.icons) assert.ok(existsSync(new URL(`../${icon.src}`, import.meta.url)), `missing ${icon.src}`);
});

// A small made-up street block, served in place of Overpass:
//   - a one-way primary road along the equator, west to east, no sidewalk tagged
//   - a footway (sidewalk) parallel to it, 55 m north, joined at both ends
const D = 0.0005;
const way = (id, nodes, tags) => ({ type: 'way', id, nodes: nodes.map((n) => n.id), geometry: nodes.map(({ lat, lon }) => ({ lat, lon })), tags });
const W = { id: 1, lat: 0, lon: 0 };
const E = { id: 2, lat: 0, lon: 0.01 };
const NW = { id: 3, lat: D, lon: 0 };
const NE = { id: 4, lat: D, lon: 0.01 };
const BLOCK = {
  elements: [
    way(10, [W, { id: 5, lat: 0, lon: 0.005 }, E], { highway: 'primary', oneway: 'yes' }),
    way(11, [NW, { id: 6, lat: D, lon: 0.005 }, NE], { highway: 'footway', footway: 'sidewalk' }),
    way(12, [W, NW], { highway: 'footway', footway: 'crossing' }),
    way(13, [E, NE], { highway: 'footway', footway: 'crossing' }),
  ],
};

test('vendored libraries are the versions vendor/package.json pins, copied unchanged', () => {
  const json = (path) => JSON.parse(readFileSync(new URL(`../vendor/${path}`, import.meta.url), 'utf8'));
  const pins = json('package.json').dependencies;
  const locked = json('package-lock.json').packages;
  const copied = json('files.json');
  assert.deepEqual(Object.keys(copied).sort(), Object.keys(pins).sort());
  for (const [name, { version, files }] of Object.entries(copied)) {
    assert.equal(locked[`node_modules/${name}`].version, pins[name], `${name}: package-lock.json`);
    const again = `run npm ci --ignore-scripts && npm run copy in vendor/`;
    assert.equal(version, pins[name], `${name} ${version} is copied but ${pins[name]} is pinned: ${again}`);
    assert.deepEqual(Object.keys(files).sort(), Object.keys(FILES[name]).sort(), `${name}: ${again}`);
    for (const [path, hash] of Object.entries(files)) {
      assert.equal(sha256(new URL(`../vendor/${path}`, import.meta.url)), hash, `vendor/${path} differs from ${name} ${version}: ${again}`);
    }
  }
});

test('version stamp: the host’s commit, else none', () => {
  const sha = 'a'.repeat(40);
  assert.equal(stamp({ CF_PAGES_COMMIT_SHA: sha }).commit, sha);
  assert.equal(stamp({ GITHUB_SHA: sha }).commit, sha);
  assert.equal(stamp({ GITHUB_SHA: 'main' }), null);
  // The service worker mustn't pre-cache it: it doesn't exist locally, and installing would fail.
  assert.ok(!readFileSync(new URL('../sw.js', import.meta.url), 'utf8').includes('version.json'));
});

test('in-browser routing: walking takes the sidewalk, driving the road', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify(BLOCK), { status: 200 });
  const a = { lat: 0, lng: 0.0001 };
  const b = { lat: 0, lng: 0.0099 };
  const walk = (await routeLocal(a, b, 'walk')).path;
  assert.ok(walk.some((p) => p.lat === D), 'walk uses the footway');
  const car = await routeLocal(a, b, 'car');
  assert.ok(car.path.every((p) => p.lat === 0), 'car stays on the road');
  // ~1.09 km of primary road at its 60 km/h typical speed.
  assert.ok(Math.abs(car.seconds - 65.5) < 2, `car time ${car.seconds}`);
  // Against the one-way: there is no other road, so no route.
  await assert.rejects(routeLocal(b, a, 'car'), RoutingError);
  // Walking ignores one-way restrictions.
  assert.ok((await routeLocal(b, a, 'walk')).path.length >= 2);
  // Too far apart for the page to download.
  await assert.rejects(routeLocal({ lat: 0, lng: 0 }, { lat: 0.5, lng: 0.5 }, 'walk'), /too far apart/);
});

test('in-browser routing reports the street names and city along the path', async () => {
  // A main street tagged with its city, and an unnamed alley, far from the block above.
  const S = { id: 21, lat: 10, lon: 10 };
  const M = { id: 22, lat: 10, lon: 10.004 };
  const T = { id: 23, lat: 10, lon: 10.008 };
  const ways = {
    elements: [
      way(30, [S, M], { highway: 'residential', name: 'Main Street', 'addr:city': 'Springfield' }),
      way(31, [M, T], { highway: 'service' }),
    ],
  };
  globalThis.fetch = async () => new Response(JSON.stringify(ways), { status: 200 });
  const { names } = await routeLocal({ lat: 10, lng: 10.0002 }, { lat: 10, lng: 10.0078 }, 'walk');
  assert.deepEqual(Object.keys(names.streets), ['Main Street']);
  assert.ok(Math.abs(names.streets['Main Street'] - 416) < 10, `Main Street ${names.streets['Main Street']} m`);
  assert.deepEqual(Object.keys(names.cities), ['Springfield']);
});

// Distance in meters from p to the polyline through `line` (flat approximation, fine at this scale).
function offLine(p, line) {
  const kx = 111320 * Math.cos((p.lat * Math.PI) / 180);
  const ky = 110540;
  let best = Infinity;
  for (let i = 1; i < line.length; i++) {
    const ax = (line[i - 1].lng - p.lng) * kx;
    const ay = (line[i - 1].lat - p.lat) * ky;
    const dx = (line[i].lng - p.lng) * kx - ax;
    const dy = (line[i].lat - p.lat) * ky - ay;
    const l2 = dx * dx + dy * dy;
    const t = l2 ? Math.min(1, Math.max(0, -(ax * dx + ay * dy) / l2)) : 0;
    best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
  }
  return best;
}

// A wiggly 3,000-point "recorded" track, about 25 km long.
function recordedTrack() {
  let seed = 5;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const pts = [];
  let lat = 32.8;
  let lng = -117.05;
  let heading = 0;
  for (let i = 0; i < 3000; i++) {
    pts.push({ lat, lng, name: '' });
    heading += (rnd() - 0.5) * 0.3 + (i % 400 < 200 ? 0.01 : -0.01);
    lat += (8 * Math.cos(heading)) / 111000;
    lng += (8 * Math.sin(heading)) / 93500;
  }
  return pts;
}

test('simplify: straight lines collapse, kept points stay, nothing strays past the tolerance', () => {
  const line = Array.from({ length: 50 }, (_, i) => ({ lat: 0, lng: i * 0.001 }));
  assert.deepEqual(simplify(line, 1), [0, 49]);
  assert.deepEqual(simplify(line, 1, [20]), [0, 20, 49]);
  const track = recordedTrack();
  for (const tol of [2, 10, 50]) {
    const kept = simplify(track, tol).map((i) => track[i]);
    const worst = Math.max(...track.map((p) => offLine(p, kept)));
    assert.ok(worst <= tol * 1.01, `tolerance ${tol}: ${worst.toFixed(2)} m`);
  }
});

test('importing a recorded track: few waypoints, faithful, named places kept', () => {
  const points = recordedTrack();
  const named = [
    { ...points[1234], lat: points[1234].lat + 0.0002, name: 'Viewpoint' }, // ~22 m off the line
    { lat: 10, lng: 10, name: 'Far away' }, // not on this track: ignored
  ];
  const { points: out, tolerance } = prepareImport({ kind: 'track', points, named });
  assert.ok(out.length <= 250 && out.length >= 10, `${out.length} waypoints`);
  assert.ok(tolerance >= 2 && tolerance <= 20, `tolerance ${tolerance}`);
  assert.ok(Math.max(...points.map((p) => offLine(p, out))) <= tolerance * 1.01);
  assert.deepEqual(out.filter((p) => p.name).map((p) => p.name), ['Viewpoint']);
  assert.deepEqual([out[0].lat, out.at(-1).lat], [points[0].lat, points.at(-1).lat]);
});

test('importing a route keeps every point and its name', () => {
  const points = [
    { lat: 1, lng: 1, name: 'A' },
    { lat: 1, lng: 1.001, name: '' },
    { lat: 1, lng: 1.002, name: 'C' }, // in line with the others: still kept, it's a planned stop
  ];
  const { points: out, tolerance } = prepareImport({ kind: 'route', points, named: [] });
  assert.equal(tolerance, 0);
  assert.deepEqual(out.map((p) => p.name), ['A', '', 'C']);
});

test('height colors run blue, green, red', () => {
  assert.equal(heightColor(0), 'rgb(36, 99, 235)');
  assert.equal(heightColor(0.5), 'rgb(26, 158, 74)');
  assert.equal(heightColor(1), 'rgb(220, 40, 40)');
  assert.equal(heightColor(-1), heightColor(0));
  assert.equal(heightColor(0.5, 0.25), 'rgba(26, 158, 74, 0.25)');
});

test('height runs cover the line, lowest blue (t 0) to highest red (t 1)', () => {
  // 2 km due north, climbing to the middle and back down; a vertex every 100 m.
  const line = Array.from({ length: 21 }, (_, i) => ({ lat: 40 + (i * 0.1) / 111.2, lng: -100 }));
  const cum = cumulative(line);
  const total = cum[cum.length - 1];
  const samples = sampleDistances(total, [], 200).map((d) => ({ d, e: 100 + 50 * Math.sin((Math.PI * d) / total) }));
  const runs = heightRuns(line, cum, samples);
  const ts = runs.map((r) => r.t);
  assert.equal(Math.min(...ts), 0);
  assert.equal(Math.max(...ts), 1);
  assert.ok(runs.length > 10 && runs.length < samples.length);
  // Consecutive runs meet, the first starts at the start and the last ends at the end.
  const close = (a, b) => haversine(a, b) < 0.01;
  assert.ok(close(runs[0].points[0], line[0]));
  assert.ok(close(runs.at(-1).points.at(-1), line.at(-1)));
  for (let i = 1; i < runs.length; i++) assert.ok(close(runs[i - 1].points.at(-1), runs[i].points[0]));
  // Every vertex of the line is in some run.
  const all = runs.flatMap((r) => r.points);
  for (const p of line) assert.ok(all.some((q) => close(p, q)));
  // Gaps in the data are left out; a flat route is all the middle color.
  samples[50].e = null;
  const gapped = heightRuns(line, cum, samples);
  assert.equal(gapped.slice(1).filter((r, i) => !close(gapped[i].points.at(-1), r.points[0])).length, 1);
  assert.deepEqual([...new Set(heightRuns(line, cum, samples.map(({ d }) => ({ d, e: 7 }))).map((r) => r.t))], [24 / 47]);
});

test('distance runs: equal stretches from start (t 0) to end (t 1), meeting end to end', () => {
  const line = [{ lat: 0, lng: 0 }, { lat: 0, lng: 0.01 }, { lat: 0.01, lng: 0.01 }, { lat: 0.01, lng: 0.02 }];
  const cum = cumulative(line);
  const runs = distanceRuns(line, cum, 10);
  assert.equal(runs.length, 10);
  assert.equal(runs[0].t, 0);
  assert.equal(runs[9].t, 1);
  const close = (a, b) => haversine(a, b) < 0.01;
  assert.ok(close(runs[0].points[0], line[0]));
  assert.ok(close(runs[9].points.at(-1), line[3]));
  for (let i = 1; i < 10; i++) assert.ok(close(runs[i - 1].points.at(-1), runs[i].points[0]));
  // Each stretch is a tenth of the route, corners included.
  for (const r of runs) assert.ok(Math.abs(cumulative(r.points).at(-1) - cum[3] / 10) < 0.5);
  assert.deepEqual(distanceRuns([line[0]], [0]), []);
});

test('direction arrows: in each half of each leg, clear of markers, pointing along the route', () => {
  // Waypoints at 0 (x 0), 2 (x 400, after a bend) and 3 (x 400, y 80): legs of 400 and 80 pixels.
  const xy = [[0, 0], [200, 0], [400, 0], [400, 80]];
  const spots = arrowSpots(xy, [0, 2, 3], 100);
  const xs = spots.map((a) => [Math.round(a.x), Math.round(a.y)]);
  // First leg: halves of 200, two arrows each, 30% into 100-pixel slots. Second: one per 40-pixel half.
  assert.deepEqual(xs, [[30, 0], [130, 0], [230, 0], [330, 0], [400, 18], [400, 58]]);
  assert.equal(spots[0].angle, 0);
  assert.equal(spots[4].angle, Math.PI / 2); // down the screen
  assert.equal(spots[1].at, 0.65);
  assert.equal(distanceAt([0, 1000, 2000, 2400], spots[1].at), 650);
  assert.equal(distanceAt([0, 1000, 2000], 2), 2000);
  // A leg too short for an arrow clear of both ends gets none; repeated points are skipped.
  assert.deepEqual(arrowSpots([[0, 0], [30, 0]], [0, 1], 100), []);
  assert.equal(arrowSpots([[0, 0], [0, 0], [100, 0]], [0, 2], 100).every((a) => a.angle === 0), true);
  // Retraced the other way, the arrows land beside the first ones.
  const back = arrowSpots([[400, 0], [0, 0]], [0, 1], 100).map((a) => Math.round(a.x));
  const out = arrowSpots([[0, 0], [400, 0]], [0, 1], 100).map((a) => Math.round(a.x));
  for (const x of back) assert.ok(out.every((o) => Math.abs(o - x) >= 30));
});

test('shared links: ?share opens the view, and drops for the editor', () => {
  assert.equal(isShareUrl('https://maptracer.app/?share#IroAY'), true);
  assert.equal(isShareUrl('https://maptracer.app/?share=#IroAY'), true);
  assert.equal(isShareUrl('https://maptracer.app/#IroAY'), false);
  assert.equal(isShareUrl('https://maptracer.app/#share'), false); // a fragment, not the flag
  assert.equal(viewLink('https://maptracer.app/#old', 'IroAY'), 'https://maptracer.app/?share#IroAY');
  assert.equal(viewLink('https://maptracer.app/?share#old', 'IroAY'), 'https://maptracer.app/?share#IroAY');
  assert.equal(editLink('https://maptracer.app/?share#IroAY'), 'https://maptracer.app/#IroAY');
  assert.equal(editLink('http://127.0.0.1:8000/?share'), 'http://127.0.0.1:8000/');
  // A GPX file's link, opened again: the route is still everything after the #.
  const link = viewLink('https://maptracer.app/', buildHash({ points: [{ lat: 1, lng: 2 }, { lat: 1.001, lng: 2 }], title: 'T' }));
  assert.equal(parseHash(link.slice(link.indexOf('#'))).title, 'T');
});

test('directions to the start: Apple Maps, the Android maps app, or Google Maps', () => {
  const start = { lat: 32.731864, lng: -117.1493 };
  const ua = {
    iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Version/18.1 Mobile/15E148 Safari/604.1',
    ipad: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.1 Safari/605.1.15', // iPadOS asks for desktop sites
    android: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36',
    windows: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36',
  };
  assert.equal(directionsLink(start, 'x', ua.iphone), 'https://maps.apple.com/?daddr=32.73186,-117.14930');
  assert.equal(directionsLink(start, 'x', ua.ipad), 'https://maps.apple.com/?daddr=32.73186,-117.14930');
  assert.equal(directionsLink(start, 'Start of Loop (east)', ua.android), 'geo:32.73186,-117.14930?q=32.73186,-117.14930(Start%20of%20Loop%20east)');
  assert.equal(directionsLink(start, '', ua.android), 'geo:32.73186,-117.14930?q=32.73186,-117.14930');
  assert.equal(directionsLink(start, 'x', ua.windows), 'https://www.google.com/maps/dir/?api=1&destination=32.73186,-117.14930');
});

test('route names: a city in the path data, then the place searched for, the main street, the date', () => {
  const pts = [{ lat: 32.73, lng: -117.15 }, { lat: 32.74, lng: -117.14 }];
  const date = new Date(2026, 11, 16);
  const locale = 'en-US';
  const base = { mode: 'run', points: pts, total: 1000, date, locale };
  assert.deepEqual(suggestNames(base), ['Run on Dec 16']);
  const streets = { 'Park Boulevard': 600, 'El Prado': 300 };
  assert.deepEqual(suggestNames({ ...base, names: { streets } }), ['Park Boulevard Run', 'Run on Dec 16']);
  // Under half the route, the street is still offered, after the date.
  assert.deepEqual(suggestNames({ ...base, total: 2000, names: { streets } }), ['Run on Dec 16', 'Park Boulevard Run']);
  const place = { name: 'Balboa Park', bbox: [32.72, 32.75, -117.16, -117.13] };
  assert.deepEqual(suggestNames({ ...base, names: { streets }, place }), ['Balboa Park Run', 'Park Boulevard Run', 'Run on Dec 16']);
  // A place the route isn't in is ignored.
  assert.deepEqual(suggestNames({ ...base, place: { name: 'Paris', bbox: [48.8, 48.9, 2.2, 2.4] } }), ['Run on Dec 16']);
  // Any city named in the paths comes first, the one covering the most route if several.
  const cities = { 'San Diego': 400, 'La Mesa': 50 };
  assert.deepEqual(suggestNames({ ...base, names: { streets, cities }, place })[0], 'San Diego Run');
  assert.equal(suggestNames({ ...base, mode: 'bike' })[0], 'Ride on Dec 16');
  assert.equal(suggestNames({ ...base, mode: 'car', names: { cities } })[0], 'San Diego Drive');
  assert.equal(mostlyInside(pts, [32.735, 32.8, -117.2, -117.1]), true, 'half the waypoints, with the padding');
  assert.equal(uniqueName('San Diego Run', ['san diego run', 'San Diego Run 2']), 'San Diego Run 3');
  assert.equal(uniqueName('North Park Run', ['San Diego Run']), 'North Park Run');
});

test('saved routes: add, update, newest first, find by link, delete, export and import', () => {
  const mem = new Map();
  const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)) };
  const lib = createLibrary(storage);
  const h1 = buildHash({ points: [{ lat: 1, lng: 2 }, { lat: 1.01, lng: 2 }], title: 'One' });
  const h2 = buildHash({ points: [{ lat: 3, lng: 4 }, { lat: 3.01, lng: 4 }], title: 'Two' });
  const a = lib.add({ title: 'One', hash: h1, mode: 'walk', distance: 1112, count: 2, updated: 1000, created: 1000 });
  const b = lib.add({ title: 'Two', hash: h2, mode: 'run', distance: 1112, count: 2, updated: 2000, created: 2000 });
  assert.deepEqual(lib.list().map((r) => r.title), ['Two', 'One']);
  assert.ok(lib.update(a.id, { updated: 3000 }));
  assert.deepEqual(lib.list().map((r) => r.title), ['One', 'Two']);
  assert.equal(lib.findByHash(h2).id, b.id);
  assert.equal(lib.update('nope', { title: 'x' }), false);
  // A copy under another name: the same route, retitled.
  const h3 = retitleHash(h1, 'One copy');
  assert.equal(parseHash(`#${h3}`).title, 'One copy');
  assert.deepEqual(parseHash(`#${h3}`).points, parseHash(`#${h1}`).points);
  // Export, then import into an empty browser and into this one (nothing new).
  const file = exportRoutes(lib.list(), 'https://maptracer.app/');
  assert.ok(file.includes(`"link": "https://maptracer.app/#${h1}"`));
  const readable = (h) => Boolean(parseHash(`#${h}`));
  const entries = parseExport(file, readable);
  assert.equal(entries.length, 2);
  assert.equal(lib.addMany(entries), 0);
  const fresh = createLibrary({ getItem: () => null, setItem: () => {} });
  assert.equal(fresh.addMany(entries), 2);
  assert.throws(() => parseExport('{"routes": []}', readable), /isn’t a MapTracer routes file/);
  assert.throws(() => parseExport('not json', readable), /isn’t a MapTracer routes file/);
  lib.remove(a.id);
  assert.deepEqual(lib.list().map((r) => r.title), ['Two']);
  // Storage that refuses: add says so.
  const full = createLibrary({ getItem: () => null, setItem: () => { throw new Error('quota'); } });
  assert.equal(full.add({ title: 'x', hash: h1 }), null);
});

test('QR codes: H with a badge for short links, Q for long, none past the limit', () => {
  const link = (n) => 'https://maptracer.app/#' + 'x'.repeat(n);
  // The badge is centered on whole modules, about the logo's width (so a little taller than wide),
  // and covers a share of the code that its error correction comfortably restores.
  const badgeOk = ({ size, badge: { w, h } }, most) =>
    w % 2 === 1 && h % 2 === 1 && (size - w) % 2 === 0 && h > w && h < 1.4 * w && (w * h) / size ** 2 <= most;
  const short = makeQr(link(30));
  assert.equal(short.ecl, 'H');
  assert.ok(badgeOk(short, 0.11));
  const long = makeQr(link(700));
  assert.equal(long.ecl, 'Q');
  assert.ok(badgeOk(long, 0.07));
  assert.equal(makeQr(link(2000)).badge, null); // M or L: no room for a badge
  assert.equal(makeQr(link(3000)), null);
  assert.equal(typeof short.dark(0, 0), 'boolean');
  assert.equal(short.dark(0, 0), true); // a finder pattern's corner
});

test('proxy: only MapTracer’s sites, each with its own referrer', () => {
  assert.equal(refererFor('https://maptracer.app'), 'https://maptracer.app/');
  assert.equal(refererFor('https://thinkaliker.github.io'), 'https://thinkaliker.github.io/MapTracer/');
  for (const bad of [null, '', 'https://evil.example', 'https://maptracer.app.evil.example', 'http://maptracer.app', 'https://www.maptracer.app']) {
    assert.equal(refererFor(bad), null, bad);
  }
  assert.equal(refererFor('http://127.0.0.1:8765'), null);
  assert.equal(refererFor('http://127.0.0.1:8765', 'http://localhost:8765, http://127.0.0.1:8765'), 'http://127.0.0.1:8765/');
});

test('proxy: requests pass only in the shapes the app sends, in a fixed order', () => {
  const at = (path) => parseRequest(new URL(`https://p.example${path}`));
  const route = '/v1/osrm/routed-foot/route/v1/driving/-117.150000,32.731000;-117.146000,32.733000';
  const ok = at(`${route}?steps=true&overview=false&geometries=polyline6`);
  assert.equal(ok.service, 'osrm');
  assert.equal(ok.upstreamUrl, `https://routing.openstreetmap.de${route.slice(8)}?geometries=polyline6&overview=false&steps=true`);
  assert.equal(at(`${route}?overview=false&steps=true&geometries=polyline6`).key, ok.key);
  const search = at('/v1/nominatim/search?format=jsonv2&limit=6&accept-language=en-US&q=Balboa%20Park');
  assert.equal(search.upstreamUrl, 'https://nominatim.openstreetmap.org/search?accept-language=en-US&format=jsonv2&limit=6&q=Balboa+Park');
  const many = Array.from({ length: 26 }, (_, i) => `-117.1${i},32.7`).join(';');
  for (const [path, status] of [
    ['/v1/osrm/routed-foot/route/v1/driving/-117.15,32.73', 400], // one waypoint
    [`/v1/osrm/routed-foot/route/v1/driving/${many}`, 400],
    ['/v1/osrm/routed-foot/route/v1/driving/-117.15,32.73;abc,32.7', 400],
    ['/v1/osrm/routed-foot/route/v1/driving/-117.15,95;-117.1,32.7', 400],
    ['/v1/osrm/routed-foot/table/v1/driving/-117.15,32.73;-117.1,32.7', 400],
    ['/v1/osrm/routed-train/route/v1/driving/-117.15,32.73;-117.1,32.7', 400],
    [`${route}?alternatives=3`, 400],
    [`${route}?steps=true&steps=false`, 400],
    ['/v1/nominatim/search?format=jsonv2', 400], // no q
    [`/v1/nominatim/search?q=${'x'.repeat(201)}`, 400],
    ['/v1/nominatim/search?q=x&limit=50', 400],
    ['/v1/nominatim/search?q=x&format=xml', 400],
    ['/v1/nominatim/reverse?lat=1&lon=2', 400],
    ['/v1/tiles/1/2/3.png', 404],
    ['/osrm/route', 404],
  ]) {
    assert.equal(at(path).status, status, path);
  }
  assert.equal(parseRequest(new URL(`https://p.example${route}`), { osrm: 'http://127.0.0.1:9' }).upstreamUrl, `http://127.0.0.1:9${route.slice(8)}`);
});

// A queue on a clock that only moves when it sleeps.
function fakeQueue(opts = {}) {
  let t = 1_000_000;
  const starts = [];
  const queue = new Queue({ intervalMs: 1100, now: () => t, sleep: async (ms) => void (t += ms), ...opts });
  const job = (key, { client = 'a', status = 200, takes = 300 } = {}) =>
    queue.submit({
      key,
      client,
      run: async () => {
        starts.push({ key, at: t });
        t += takes;
        return { status, type: 'application/json', body: key };
      },
    });
  return { queue, job, starts, advance: (ms) => (t += ms) };
}

test('proxy queue: first come, first served, one at a time, 1.1 s apart', async () => {
  const { job, starts } = fakeQueue();
  const answers = await Promise.all(['a', 'b', 'c', 'd'].map((k, i) => job(k, { client: `c${i}` })));
  assert.deepEqual(answers.map((a) => a.body), ['a', 'b', 'c', 'd']);
  assert.deepEqual(starts.map((s) => s.key), ['a', 'b', 'c', 'd']);
  for (let i = 1; i < starts.length; i++) assert.ok(starts[i].at - starts[i - 1].at >= 1100);
  // A slow answer holds the next one back until it's in (one connection), then the gap applies.
  const slow = fakeQueue();
  await Promise.all([slow.job('x', { takes: 3000 }), slow.job('y', { client: 'b' })]);
  assert.equal(slow.starts[1].at - slow.starts[0].at, 3000);
});

test('proxy queue: the same request waiting twice is sent once', async () => {
  const { job, starts } = fakeQueue();
  const [a, b] = await Promise.all([job('same', { client: 'x' }), job('same', { client: 'y' })]);
  assert.equal(starts.length, 1);
  assert.equal(a.body, 'same');
  assert.equal(b.body, 'same');
});

test('proxy queue: a long line, a busy device and a 429 are turned away or slowed', async () => {
  const { job, queue } = fakeQueue();
  const waiting = [];
  for (let i = 0; i < 8; i++) waiting.push(job(`k${i}`, { client: `c${i}` }));
  const full = await job('late', { client: 'z' });
  assert.equal(full.status, 503);
  assert.ok(full.refused && full.retryAfter >= 8);
  await Promise.all(waiting);
  assert.equal(queue.load, 0);

  const mine = fakeQueue({ perClient: 2 });
  const two = [mine.job('m1'), mine.job('m2')];
  const third = await mine.job('m3');
  assert.equal(third.status, 429);
  await Promise.all(two);
  assert.equal((await mine.job('m4')).status, 200); // free again once answered

  const minute = fakeQueue({ perMinute: 3 });
  for (let i = 0; i < 3; i++) await minute.job(`p${i}`);
  const over = await minute.job('p3');
  assert.equal(over.status, 429);
  assert.ok(over.retryAfter > 0 && over.retryAfter <= 60);

  const slowed = fakeQueue();
  await Promise.all([slowed.job('r1', { status: 429 }), slowed.job('r2', { client: 'b' })]);
  assert.ok(slowed.starts[1].at - slowed.starts[0].at >= 5000);
});

for (const [name, fn] of tests) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}
console.log(`\n${passed} passed`);
