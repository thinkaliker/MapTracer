// Route <-> URL fragment.
//
// Everything lives after the '#', which browsers never send to the server, so a link
// carries the whole route without anything being stored anywhere.
//
//   r  waypoints: Google's encoded-polyline algorithm at 1e-5° (about 1 m), written
//      with the URL-safe base64 alphabet instead of ASCII 63-126 so that no character
//      needs percent-escaping when the link is copied or pasted
//   n  waypoint names, each percent-encoded, comma-separated, trailing blanks dropped
//   t  route title, percent-encoded
//   f  which segments follow OSM ways: one bit per segment, packed six to a character in the
//      same alphabet
//   e  the router for segments that follow ways: osrm | local
//   u  units: km | mi
//   m  mode of transport: walk | run | bike | car
//   s  running speed on the flat, km/h (only with m=run)
//   l  base layer key
//   o  overlay keys, comma-separated
//
// Anything equal to its default (below) is left out to keep links short, and a missing key reads
// back as that default, not as the viewer's own preference, so a link shows the same thing to
// everyone. The defaults must therefore never change, or old links would change meaning.

import { DEFAULT_LAYER } from './layers.js';
import { DEFAULT_MODE, DEFAULT_RUN_KMH } from './pace.js';
import { DEFAULT_ENGINE } from './routing.js';

export const LINK_DEFAULTS = {
  units: 'metric',
  mode: DEFAULT_MODE, // walk
  runKmh: DEFAULT_RUN_KMH, // 10
  engine: DEFAULT_ENGINE, // osrm
  layer: DEFAULT_LAYER, // osm
};

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const INDEX = new Map([...ALPHABET].map((c, i) => [c, i]));
const SCALE = 1e5;

function encodeInt(v) {
  let n = v < 0 ? -v * 2 - 1 : v * 2; // zigzag: small magnitudes, either sign, stay short
  let out = '';
  while (n >= 32) {
    out += ALPHABET[32 | n % 32];
    n = Math.floor(n / 32);
  }
  return out + ALPHABET[n];
}

export function encodePoints(points) {
  let out = '';
  let lat = 0;
  let lng = 0;
  for (const p of points) {
    const la = Math.round(p.lat * SCALE);
    const ln = Math.round(p.lng * SCALE);
    out += encodeInt(la - lat) + encodeInt(ln - lng);
    lat = la;
    lng = ln;
  }
  return out;
}

export function decodePoints(str) {
  let i = 0;
  const readInt = () => {
    let n = 0;
    let factor = 1;
    let c;
    do {
      if (i >= str.length) throw new Error('Route data is cut short');
      c = INDEX.get(str[i++]);
      if (c === undefined) throw new Error('Route data has an invalid character');
      n += (c % 32) * factor;
      factor *= 32;
    } while (c >= 32);
    return n % 2 ? -(n + 1) / 2 : n / 2;
  };
  const points = [];
  let lat = 0;
  let lng = 0;
  while (i < str.length) {
    lat += readInt();
    lng += readInt();
    const p = { lat: lat / SCALE, lng: lng / SCALE };
    if (Math.abs(p.lat) > 90 || !Number.isFinite(p.lng)) throw new Error('Route data is out of range');
    points.push(p);
  }
  return points;
}

function packBits(bits) {
  let out = '';
  for (let i = 0; i < bits.length; i += 6) {
    let v = 0;
    for (let j = 0; j < 6; j++) v = v * 2 + (bits[i + j] ? 1 : 0);
    out += ALPHABET[v];
  }
  return out;
}

function unpackBits(str, count) {
  const bits = [];
  for (const c of str) {
    const v = INDEX.get(c) ?? 0;
    for (let j = 5; j >= 0; j--) bits.push(Boolean((v >> j) & 1));
  }
  return Array.from({ length: Math.max(0, count) }, (_, i) => bits[i] || false);
}

const decode = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** The fragment (without '#') for a route, or '' when there is nothing to share. */
export function buildHash({ points, title, units, mode, runKmh, engine, layer, overlays }) {
  if (!points.length && !title) return '';
  const parts = [];
  if (points.length) parts.push('r=' + encodePoints(points));
  let last = points.length - 1;
  while (last >= 0 && !points[last].name) last--;
  if (last >= 0) {
    parts.push('n=' + points.slice(0, last + 1).map((p) => encodeURIComponent(p.name || '')).join(','));
  }
  // A point's `follow` describes the segment that arrives at it, so the first point has none.
  const follow = points.slice(1).map((p) => Boolean(p.follow));
  if (follow.some(Boolean)) parts.push('f=' + packBits(follow));
  const d = LINK_DEFAULTS;
  if (points.length > 1 && engine && engine !== d.engine) parts.push('e=' + engine);
  if (title) parts.push('t=' + encodeURIComponent(title));
  if (units === 'imperial') parts.push('u=mi');
  if (mode && mode !== d.mode) parts.push('m=' + mode);
  const speed = Number((runKmh || d.runKmh).toFixed(1));
  if (mode === 'run' && speed !== d.runKmh) parts.push('s=' + speed);
  if (layer && layer !== d.layer) parts.push('l=' + layer);
  if (overlays?.length) parts.push('o=' + overlays.join(','));
  return parts.join('&');
}

/**
 * Parses a fragment. Returns null when it holds no MapTracer route, otherwise
 * { points, names, follow, engine, title, units, mode, runKmh, layer, overlays }, where follow[i] is
 * whether the segment into point i + 1 follows OSM ways, and missing settings are their defaults.
 * Throws on a damaged route.
 */
export function parseHash(hash) {
  const raw = {};
  for (const part of hash.replace(/^#/, '').split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    raw[eq < 0 ? part : part.slice(0, eq)] = eq < 0 ? '' : part.slice(eq + 1);
  }
  if (raw.r == null && raw.t == null) return null;
  const points = raw.r ? decodePoints(raw.r) : [];
  return {
    points,
    names: raw.n ? raw.n.split(',').map(decode) : [],
    follow: unpackBits(raw.f || '', points.length - 1),
    engine: raw.e || LINK_DEFAULTS.engine,
    title: raw.t ? decode(raw.t) : '',
    units: raw.u === 'mi' ? 'imperial' : LINK_DEFAULTS.units,
    mode: raw.m || LINK_DEFAULTS.mode,
    runKmh: Number(raw.s) > 0 ? Number(raw.s) : LINK_DEFAULTS.runKmh,
    layer: raw.l || LINK_DEFAULTS.layer,
    overlays: raw.o ? raw.o.split(',').filter(Boolean) : [],
  };
}
