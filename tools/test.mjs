// Unit checks for the pure modules: node tools/test.mjs
import assert from 'node:assert/strict';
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

let passed = 0;
const test = (name, fn) => {
  fn();
  passed++;
  console.log(`ok - ${name}`);
};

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
      { lat: 1.1, lng: 2.1, name: '' },
      { lat: 1.2, lng: 2.2, name: 'Summit & café = 100%' },
      { lat: 1.3, lng: 2.3, name: '' },
    ],
    title: 'Sunday loop #3',
    units: 'imperial',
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
  const cum = [0, 1234.5, 5000];
  const ds = sampleDistances(cum, 800, 10);
  assert.equal(ds[0], 0);
  assert.equal(ds[ds.length - 1], 5000);
  assert.ok(ds.includes(1234.5));
  assert.ok(ds.length <= 802);
  assert.equal(sampleDistances([0], 800, 10).length, 0);
  assert.ok(sampleDistances([0, 1e7]).length <= 802);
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

console.log(`\n${passed} passed`);
