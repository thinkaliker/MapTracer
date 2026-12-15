// Elevation from Terrarium terrain tiles (the Mapzen "Terrain Tiles" dataset on AWS Open Data).
//
// These are ordinary PNG map tiles, served with CORS and no key, whose pixels pack a height
// in metres into their RGB channels. Decoding them in a canvas gives the whole profile in the
// browser, with no elevation API to call and no rate limit to respect.

import { clamp, climb, cumulative, pointAtDistance, sampleDistances } from './geo.js';

const tileUrl = (z, x, y) => `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`;
const TILE = 256;
const MAX_ZOOM = 14; // about 10 m per pixel at mid-latitudes; the dataset stops at 15
const MIN_ZOOM = 5;
const MAX_TILES = 32; // per profile: zoom steps down until the route fits in this many
const CACHE_LIMIT = 160; // decoded tiles kept in memory (256 KB each)

const cache = new Map(); // "z/x/y" -> Promise<Float32Array | null>, in least-recently-used order

const mod = (a, n) => ((a % n) + n) % n;

function globalPixel(lat, lng, z) {
  const size = TILE * 2 ** z;
  const s = Math.sin((clamp(lat, -85.0511, 85.0511) * Math.PI) / 180);
  return [((lng + 180) / 360) * size, (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * size];
}

// Pixel (gx, gy) in world pixel space at zoom z: which tile, and where inside it.
function locate(z, gx, gy) {
  const n = 2 ** z;
  const x = mod(gx, n * TILE);
  const y = clamp(gy, 0, n * TILE - 1);
  const tx = Math.floor(x / TILE);
  const ty = Math.floor(y / TILE);
  return { key: `${z}/${tx}/${ty}`, offset: (y - ty * TILE) * TILE + (x - tx * TILE) };
}

// The four pixels around a point, for bilinear interpolation. Pixel centres sit at +0.5.
function corners(lat, lng, z) {
  const [px, py] = globalPixel(lat, lng, z);
  const x0 = Math.floor(px - 0.5);
  const y0 = Math.floor(py - 0.5);
  return { x0, y0, fx: px - 0.5 - x0, fy: py - 0.5 - y0 };
}

function tileKeys(coords, z) {
  const keys = new Set();
  for (const { lat, lng } of coords) {
    const { x0, y0 } = corners(lat, lng, z);
    for (const dx of [0, 1]) for (const dy of [0, 1]) keys.add(locate(z, x0 + dx, y0 + dy).key);
  }
  return keys;
}

function heightAt(grids, z, lat, lng) {
  const { x0, y0, fx, fy } = corners(lat, lng, z);
  const h = (dx, dy) => {
    const { key, offset } = locate(z, x0 + dx, y0 + dy);
    const grid = grids.get(key);
    return grid ? grid[offset] : null;
  };
  const h00 = h(0, 0);
  const h10 = h(1, 0);
  const h01 = h(0, 1);
  const h11 = h(1, 1);
  if (h00 == null || h10 == null || h01 == null || h11 == null) return h00 ?? h10 ?? h01 ?? h11;
  return h00 * (1 - fx) * (1 - fy) + h10 * fx * (1 - fy) + h01 * (1 - fx) * fy + h11 * fx * fy;
}

async function fetchTile(key) {
  const [z, x, y] = key.split('/');
  const res = await fetch(tileUrl(z, x, y));
  if (res.status === 403 || res.status === 404) return null; // no data here (S3 answers 403 for missing keys)
  if (!res.ok) throw new Error(`Elevation tile ${key}: HTTP ${res.status}`);
  // No colour management: the RGB values are data, and any conversion would corrupt the heights.
  const bitmap = await createImageBitmap(await res.blob(), {
    colorSpaceConversion: 'none',
    premultiplyAlpha: 'none',
  });
  const canvas = document.createElement('canvas');
  canvas.width = TILE;
  canvas.height = TILE;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, 0, TILE, TILE);
  bitmap.close?.();
  const { data } = ctx.getImageData(0, 0, TILE, TILE);
  const out = new Float32Array(TILE * TILE);
  for (let i = 0, j = 0; i < out.length; i++, j += 4) {
    out[i] = data[j] * 256 + data[j + 1] + data[j + 2] / 256 - 32768;
  }
  return out;
}

function getTile(key) {
  let p = cache.get(key);
  if (p) {
    cache.delete(key);
  } else {
    p = fetchTile(key).catch((err) => {
      cache.delete(key); // let a later attempt retry
      throw err;
    });
  }
  cache.set(key, p);
  while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
  return p;
}

async function eachLimited(items, limit, fn) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/**
 * Elevation profile along a route line (`line`, {lat, lng} points) whose waypoints sit at the
 * indexes `wpIndex`. Returns { points, cum, marks, samples: [{d, e}], wp, up, down, min, max }:
 * `cum` is distance along the line at each point, `marks` the waypoints' distances and `wp`
 * their elevations. Elevations are metres; any may be null where the dataset has no value.
 */
export async function computeProfile(line, wpIndex) {
  const points = line.map(({ lat, lng }) => ({ lat, lng }));
  const cum = cumulative(points);
  const marks = wpIndex.map((i) => cum[i]);
  const ds = sampleDistances(cum[cum.length - 1] || 0, marks);
  const coords = ds.map((d) => pointAtDistance(points, cum, d));
  const waypoints = wpIndex.map((i) => points[i]);
  const everything = coords.concat(waypoints);

  let z = MAX_ZOOM;
  let keys = tileKeys(everything, z);
  while (keys.size > MAX_TILES && z > MIN_ZOOM) keys = tileKeys(everything, --z);

  const grids = new Map();
  await eachLimited([...keys], 6, async (key) => grids.set(key, await getTile(key)));

  const samples = ds.map((d, i) => ({ d, e: heightAt(grids, z, coords[i].lat, coords[i].lng) }));
  const wp = waypoints.map((p) => heightAt(grids, z, p.lat, p.lng));
  let min = null;
  let max = null;
  for (const { e } of samples) {
    if (e == null) continue;
    if (min == null || e < min) min = e;
    if (max == null || e > max) max = e;
  }
  const { up, down } = climb(samples.map((s) => s.e));
  return { points, cum, marks, samples, wp, up, down, min, max };
}
