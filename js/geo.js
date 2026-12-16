// Geometry and unit formatting. Pure functions only (no DOM), so tools/test.mjs can run them in Node.

export const EARTH_RADIUS_M = 6371008.8; // IUGG mean radius
const RAD = Math.PI / 180;
const MAX_LAT = 85.0511287798; // Web Mercator limit

export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Great-circle distance between two {lat, lng} points, in meters. */
export function haversine(a, b) {
  const dLat = (b.lat - a.lat) * RAD;
  const dLng = (b.lng - a.lng) * RAD;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * RAD) * Math.cos(b.lat * RAD) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Distance from the start to each point, in meters. */
export function cumulative(points) {
  const out = new Array(points.length);
  let total = 0;
  for (let i = 0; i < points.length; i++) {
    if (i > 0) total += haversine(points[i - 1], points[i]);
    out[i] = total;
  }
  return out;
}

const mercY = (lat) => Math.log(Math.tan(Math.PI / 4 + (clamp(lat, -MAX_LAT, MAX_LAT) * RAD) / 2));
const unMercY = (y) => (2 * Math.atan(Math.exp(y)) - Math.PI / 2) / RAD;

/**
 * The point a fraction t of the way from a to b, along the straight line the map
 * actually draws (straight in Web Mercator), so markers placed with it sit on the line.
 */
export function interpolate(a, b, t) {
  const ya = mercY(a.lat);
  return { lat: unMercY(ya + (mercY(b.lat) - ya) * t), lng: a.lng + (b.lng - a.lng) * t };
}

/** The point d meters along the route. `cum` is cumulative(points). */
export function pointAtDistance(points, cum, d) {
  const last = points.length - 1;
  if (last < 0) return null;
  if (d <= 0 || last === 0) return { lat: points[0].lat, lng: points[0].lng };
  if (d >= cum[last]) return { lat: points[last].lat, lng: points[last].lng };
  let lo = 0;
  let hi = last;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (cum[mid] <= d) lo = mid;
    else hi = mid;
  }
  const span = cum[hi] - cum[lo];
  return interpolate(points[lo], points[hi], span > 0 ? (d - cum[lo]) / span : 0);
}

/**
 * Distances (meters) at which to sample elevation along a route of length `total`: evenly
 * spaced, no closer than `minSpacing`, at most `maxSamples`, plus the `marks` (waypoints) so
 * the profile's corners line up with them.
 */
export function sampleDistances(total, marks = [], maxSamples = 800, minSpacing = 10) {
  if (!(total > 0)) return [];
  const steps = Math.max(1, Math.min(maxSamples - 1, Math.ceil(total / minSpacing)));
  const all = [];
  for (let i = 0; i <= steps; i++) all.push((total * i) / steps);
  all.push(...marks);
  all.sort((a, b) => a - b);
  const out = [];
  for (const d of all) if (!out.length || d - out[out.length - 1] > 0.5) out.push(d);
  return out;
}

/**
 * Total ascent and descent. A change only counts once it exceeds `threshold`
 * meters from the last counted level, which filters terrain-model noise the same
 * way a GPS unit's barometric hysteresis does.
 */
export function climb(elevations, threshold = 3) {
  let up = 0;
  let down = 0;
  let ref = null;
  for (const e of elevations) {
    if (e == null) continue;
    if (ref == null) {
      ref = e;
      continue;
    }
    const d = e - ref;
    if (d >= threshold) {
      up += d;
      ref = e;
    } else if (d <= -threshold) {
      down -= d;
      ref = e;
    }
  }
  return { up, down };
}

/** Elevation at distance d, linearly interpolated between samples ({d, e}). */
export function elevationAt(samples, d) {
  const n = samples.length;
  if (!n) return null;
  let lo = 0;
  let hi = n - 1;
  if (d <= samples[0].d) hi = 0;
  else if (d >= samples[hi].d) lo = hi;
  else {
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (samples[mid].d <= d) lo = mid;
      else hi = mid;
    }
  }
  const a = samples[lo];
  const b = samples[hi];
  if (a.e == null) return b.e;
  if (b.e == null || lo === hi) return a.e;
  const span = b.d - a.d;
  return span > 0 ? a.e + ((b.e - a.e) * (d - a.d)) / span : a.e;
}

/** Average grade (rise / run) over a window centered on d. */
export function gradeAt(samples, d) {
  const total = samples.length ? samples[samples.length - 1].d : 0;
  if (total <= 0) return null;
  const half = Math.max(50, total / 100); // wide enough to smooth terrain-model noise
  const a = clamp(d - half, 0, total);
  const b = clamp(d + half, 0, total);
  const ea = elevationAt(samples, a);
  const eb = elevationAt(samples, b);
  if (ea == null || eb == null || b - a < 1) return null;
  return (eb - ea) / (b - a);
}

/* ---------- units ---------- */

const FT_PER_M = 1 / 0.3048;

export const UNITS = {
  metric: { dist: 'km', distPerM: 1 / 1000, elev: 'm', elevPerM: 1, short: 'm', shortPerM: 1, shortBelowM: 1000 },
  imperial: {
    dist: 'mi',
    distPerM: 1 / 1609.344,
    elev: 'ft',
    elevPerM: FT_PER_M,
    short: 'ft',
    shortPerM: FT_PER_M,
    shortBelowM: 160.9344, // 0.1 mi
  },
};

const formatters = new Map();
export function numberFormat(digits) {
  let f = formatters.get(digits);
  if (!f) {
    f = new Intl.NumberFormat(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits });
    formatters.set(digits, f);
  }
  return f;
}

/** A route length split into number and unit, always in km or mi. */
export function distanceParts(m, units) {
  const u = UNITS[units];
  const v = m * u.distPerM;
  const digits = v < 100 ? 2 : v < 1000 ? 1 : 0;
  return { value: numberFormat(digits).format(v), unit: u.dist };
}

/** A distance as text. With `auto`, short distances switch to m or ft. */
export function formatDistance(m, units, { auto = true } = {}) {
  const u = UNITS[units];
  if (auto && m < u.shortBelowM) return `${numberFormat(0).format(m * u.shortPerM)} ${u.short}`;
  const { value, unit } = distanceParts(m, units);
  return `${value} ${unit}`;
}

export function formatElevation(m, units) {
  const u = UNITS[units];
  return `${numberFormat(0).format(m * u.elevPerM)} ${u.elev}`;
}

/**
 * Douglas–Peucker simplification: the indexes of the points to keep so that the kept line stays
 * within `tolerance` meters of every original point. Indexes in `keep` are always kept.
 */
export function simplify(points, tolerance, keep = []) {
  const n = points.length;
  if (n <= 2) return points.map((_, i) => i);
  // Meters on a flat projection around the middle latitude: plenty for tolerances of a few meters.
  const midLat = points[Math.floor(n / 2)].lat;
  const kx = 111320 * Math.cos(midLat * RAD);
  const ky = 110540;
  const x = points.map((p) => p.lng * kx);
  const y = points.map((p) => p.lat * ky);
  const kept = new Uint8Array(n);
  kept[0] = kept[n - 1] = 1;
  for (const i of keep) if (i >= 0 && i < n) kept[i] = 1;
  const spans = [];
  let prev = 0;
  for (let i = 1; i < n; i++) {
    if (kept[i]) {
      spans.push([prev, i]);
      prev = i;
    }
  }
  while (spans.length) {
    const [a, b] = spans.pop();
    const dx = x[b] - x[a];
    const dy = y[b] - y[a];
    const len2 = dx * dx + dy * dy;
    let worst = -1;
    let at = -1;
    for (let i = a + 1; i < b; i++) {
      const t = len2 ? clamp(((x[i] - x[a]) * dx + (y[i] - y[a]) * dy) / len2, 0, 1) : 0;
      const d = Math.hypot(x[a] + t * dx - x[i], y[a] + t * dy - y[i]);
      if (d > worst) [worst, at] = [d, i];
    }
    if (worst > tolerance) {
      kept[at] = 1;
      spans.push([a, at], [at, b]);
    }
  }
  const out = [];
  for (let i = 0; i < n; i++) if (kept[i]) out.push(i);
  return out;
}

/**
 * The route split into runs of similar height, to color it by elevation: [{t, points}], with `t`
 * from 0 at the lowest sample to 1 at the highest, in `levels` steps. `points` and `cum` are the
 * line and its cumulative distances; `samples` the profile's [{d, e}]. Gaps in the data are left out.
 */
export function heightRuns(points, cum, samples, levels = 48) {
  let lo = Infinity;
  let hi = -Infinity;
  for (const { e } of samples) {
    if (e == null) continue;
    lo = Math.min(lo, e);
    hi = Math.max(hi, e);
  }
  const runs = [];
  if (!(hi >= lo) || points.length < 2) return runs;
  let run = null;
  let j = 0; // the next line vertex to consider
  for (let i = 0; i + 1 < samples.length; i++) {
    const a = samples[i];
    const b = samples[i + 1];
    if (a.e == null || b.e == null) {
      run = null;
      continue;
    }
    const t = hi > lo ? ((a.e + b.e) / 2 - lo) / (hi - lo) : 0.5;
    const level = Math.round(t * (levels - 1)) / (levels - 1);
    if (!run || run.t !== level) {
      run = { t: level, points: [pointAtDistance(points, cum, a.d)] };
      runs.push(run);
    }
    while (j < points.length && cum[j] < b.d) {
      if (cum[j] > a.d) run.points.push({ lat: points[j].lat, lng: points[j].lng });
      j++;
    }
    run.points.push(pointAtDistance(points, cum, b.d));
  }
  return runs;
}

/**
 * The route split into `levels` equal lengths, to color it from start to end: [{t, points}], with
 * `t` from 0 for the first stretch to 1 for the last. `points` and `cum` are the line and its
 * cumulative distances.
 */
export function distanceRuns(points, cum, levels = 64) {
  const total = cum[cum.length - 1] || 0;
  const runs = [];
  if (!(total > 0)) return runs;
  let j = 0;
  for (let k = 0; k < levels; k++) {
    const a = (total * k) / levels;
    const b = (total * (k + 1)) / levels;
    const run = { t: k / (levels - 1), points: [pointAtDistance(points, cum, a)] };
    while (j < points.length && cum[j] < b) {
      if (cum[j] > a) run.points.push({ lat: points[j].lat, lng: points[j].lng });
      j++;
    }
    run.points.push(pointAtDistance(points, cum, b));
    runs.push(run);
  }
  return runs;
}

/**
 * Where to put direction arrows along a line in screen space ([[x, y]]) whose waypoints are at the
 * indexes `stops`: [{x, y, angle, at}]. Each half of each leg (waypoint to midpoint, where its
 * handle sits, and on) gets arrows about `spacing` apart, kept `clear` from both ends, so none sits
 * on a marker and every leg with room shows its direction. Each arrow sits 30% into its slot, so
 * a leg retraced the other way puts its arrows beside these, not on them. `angle` is the direction
 * of travel in radians (y down, as on screen); `at` the segment index plus the fraction along it.
 */
export function arrowSpots(xy, stops, spacing, clear = 18) {
  const len = [0];
  for (let i = 1; i < xy.length; i++) len.push(len[i - 1] + Math.hypot(xy[i][0] - xy[i - 1][0], xy[i][1] - xy[i - 1][1]));
  const targets = [];
  for (let k = 1; k < stops.length; k++) {
    const a = len[stops[k - 1]];
    const b = len[stops[k]];
    for (const [lo, hi] of [[a, (a + b) / 2], [(a + b) / 2, b]]) {
      if (hi - lo < 2 * clear) continue;
      const n = Math.max(1, Math.round((hi - lo) / spacing));
      for (let j = 0; j < n; j++) targets.push(clamp(lo + ((hi - lo) * (j + 0.3)) / n, lo + clear, hi - clear));
    }
  }
  const out = [];
  let i = 1;
  for (const t of targets) {
    while (i < xy.length - 1 && (len[i] < t || len[i] === len[i - 1])) i++;
    const seg = len[i] - len[i - 1];
    if (!(seg > 0)) continue;
    const [x0, y0] = xy[i - 1];
    const [x1, y1] = xy[i];
    const f = clamp((t - len[i - 1]) / seg, 0, 1);
    out.push({ x: x0 + (x1 - x0) * f, y: y0 + (y1 - y0) * f, angle: Math.atan2(y1 - y0, x1 - x0), at: i - 1 + f });
  }
  return out;
}

/** Distance along the line at `at` (a segment index plus a fraction, as alongLine gives). */
export function distanceAt(cum, at) {
  const i = Math.min(Math.floor(at), cum.length - 2);
  return cum[i] + (cum[i + 1] - cum[i]) * (at - i);
}
