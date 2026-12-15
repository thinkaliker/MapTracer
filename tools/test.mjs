// Unit checks for the pure modules: node tools/test.mjs
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { buildHash, decodePoints, encodePoints, parseHash } from '../js/codec.js';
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
import { niceStep } from '../js/profile.js';
import { durationParts, routeMode, speedFor, timeAt, timeline } from '../js/pace.js';
import { RoutingError, decodePolyline, routeLocal } from '../js/routing.js';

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
});

test('random routes round-trip exactly after rounding', () => {
  for (let run = 0; run < 50; run++) {
    const pts = Array.from({ length: 1 + Math.floor(Math.random() * 40) }, () => ({
      lat: Math.round((Math.random() * 170 - 85) * 1e5) / 1e5,
      lng: Math.round((Math.random() * 360 - 180) * 1e5) / 1e5,
    }));
    const back = decodePoints(encodePoints(pts));
    back.forEach((p, i) => {
      assert.ok(Math.abs(p.lat - pts[i].lat) < 1e-9);
      assert.ok(Math.abs(p.lng - pts[i].lng) < 1e-9);
    });
  }
});

test('damaged routes throw instead of loading garbage', () => {
  assert.throws(() => decodePoints('ab*c'));
  const s = encodePoints([{ lat: 10.5, lng: 20.25 }]);
  assert.throws(() => decodePoints(s.slice(0, -1)));
});

test('hash carries names, title, units, layer and overlays', () => {
  const state = {
    points: [
      { lat: 1, lng: 2, name: 'Trailhead, north' },
      { lat: 1.1, lng: 2.1, name: '', follow: true },
      { lat: 1.2, lng: 2.2, name: 'Summit & café = 100%', follow: false },
      { lat: 1.3, lng: 2.3, name: '', follow: true },
    ],
    title: 'Sunday loop #3',
    units: 'imperial',
    mode: 'bike',
    engine: 'local',
    layer: 'topo',
    overlays: ['hiking'],
  };
  const hash = buildHash(state);
  assert.ok(!hash.includes('#'), 'no raw # in the fragment');
  const parsed = parseHash('#' + hash);
  assert.equal(parsed.title, 'Sunday loop #3');
  assert.equal(parsed.units, 'imperial');
  assert.equal(parsed.layer, 'topo');
  assert.deepEqual(parsed.overlays, ['hiking']);
  assert.deepEqual(parsed.names, ['Trailhead, north', '', 'Summit & café = 100%']);
  assert.equal(parsed.points.length, 4);
  assert.equal(parsed.mode, 'bike');
  assert.equal(parsed.engine, 'local');
  assert.deepEqual(parsed.follow, [true, false, true]);
});

test('segment flags survive any length, and are omitted when all straight', () => {
  for (const n of [2, 6, 7, 13, 50]) {
    const flags = Array.from({ length: n - 1 }, (_, i) => i % 3 === 0 || i === n - 2);
    const points = Array.from({ length: n }, (_, i) => ({ lat: i / 100, lng: i / 50, name: '', follow: i > 0 && flags[i - 1] }));
    const parsed = parseHash(buildHash({ points, title: '', units: 'metric', layer: 'osm', overlays: [] }));
    assert.deepEqual(parsed.follow, flags, `n=${n}`);
  }
  const straight = [{ lat: 0, lng: 0 }, { lat: 1, lng: 1, follow: false }];
  assert.ok(!buildHash({ points: straight, title: '', units: 'metric', overlays: [] }).includes('f='));
  assert.deepEqual(parseHash('#r=' + encodePoints(straight)).follow, [false]); // older links
});

test('settings equal to their defaults are left out, and read back as defaults', () => {
  const points = [{ lat: 1, lng: 2 }, { lat: 1.01, lng: 2.01 }];
  const base = { points, title: '', overlays: [] };
  const hash = buildHash({ ...base, units: 'metric', mode: 'walk', runKmh: 10, engine: 'osrm', layer: 'osm' });
  assert.equal(hash, 'r=' + encodePoints(points));
  const parsed = parseHash('#' + hash);
  assert.deepEqual(
    [parsed.units, parsed.mode, parsed.engine, parsed.layer, parsed.runKmh],
    ['metric', 'walk', 'osrm', 'osm', 10],
  );
  assert.equal(buildHash({ ...base, units: 'metric', mode: 'run', runKmh: 10.04, engine: 'osrm', layer: 'osm' }), hash + '&m=run');
  // Links from before defaults were dropped still read the same.
  const old = parseHash(`#${hash}&e=local&u=mi&m=bike&l=topo`);
  assert.deepEqual([old.units, old.mode, old.engine, old.layer], ['imperial', 'bike', 'local', 'topo']);
});

test('empty route gives an empty hash; foreign hashes are ignored', () => {
  assert.equal(buildHash({ points: [], title: '', units: 'metric', layer: 'osm', overlays: [] }), '');
  assert.equal(parseHash('#section-2'), null);
  assert.equal(parseHash(''), null);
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

test('running speed rides along in the link', () => {
  const points = [{ lat: 0, lng: 0 }, { lat: 0.01, lng: 0.01 }];
  const hash = buildHash({ points, title: '', units: 'metric', mode: 'run', runKmh: 11.25, layer: 'osm', overlays: [] });
  assert.match(hash, /m=run&s=11.3/);
  assert.equal(parseHash('#' + hash).runKmh, 11.3);
  assert.ok(!buildHash({ points, title: '', units: 'metric', mode: 'walk', runKmh: 11, overlays: [] }).includes('s='));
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

for (const [name, fn] of tests) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}
console.log(`\n${passed} passed`);
